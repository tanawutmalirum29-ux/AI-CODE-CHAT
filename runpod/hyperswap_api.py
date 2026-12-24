"""Private HyperSwap image API. The official FaceFusion CLI handles inference and content checks."""
import asyncio
from gpu_control import GPUManager, managed_job
from pod_pair import register_pairing, installation
import base64
from resource_manager import collect_resources, MIB
import hmac
import io
import json
import os
import signal
import sys
import tempfile
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from PIL import Image, ImageOps

ROOT = Path(os.environ["HYPERSWAP_HOME"])
SOURCE = ROOT / "facefusion"
KEY = (ROOT / "api.key").read_text().strip()
MODEL = "hyperswap_1a_256"
MAX_BYTES = 24 * 1024 * 1024
Image.MAX_IMAGE_PIXELS = 16_000_000
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
register_pairing(app, int(os.environ.get("AICC_PUBLIC_PORT", "8001")), "hyperswap", KEY)
slot = asyncio.Lock()
gpu = GPUManager()


def memory_strategy(free_mib, workspace):
    # FaceFusion 3.10.1 keeps ONNX sessions for the lifetime of this one
    # headless job in tolerant mode. Use smaller pools as pressure rises.
    remaining = (free_mib or 0) - workspace / MIB
    return "tolerant" if remaining >= 8192 else "moderate" if remaining >= 4096 else "strict"


def auth(request):
    if not hmac.compare_digest(request.headers.get("authorization", "").encode(),
                               ("Bearer " + KEY).encode()):
        raise HTTPException(401, "Invalid API key")


@app.get("/health")
async def health():
    return {**installation(), "status": "ok", "model": MODEL, "busy": slot.locked(),
            "inference_verified": installation().get("installation", {}).get("phase") == "ready"}


@app.get("/v1/models")
async def models(request: Request):
    auth(request)
    return {"object": "list", "data": [{"id": MODEL, "object": "model",
            "owned_by": "facefusion", "type": "face_swap"}]}


async def read_body(request):
    chunks = bytearray()
    async for chunk in request.stream():
        if len(chunks) + len(chunk) > MAX_BYTES:
            raise HTTPException(413, "Request too large")
        chunks.extend(chunk)
    try:
        data = json.loads(chunks)
        if not isinstance(data, dict):
            raise ValueError()
        return data
    except (ValueError, UnicodeError):
        raise HTTPException(400, "Invalid JSON")


def save_image(value, path):
    if not isinstance(value, str):
        raise HTTPException(400, "Expected a base64 image")
    if value.startswith("data:image/"):
        value = value.partition(",")[2]
    try:
        raw = base64.b64decode(value, validate=True)
        if len(raw) > 8 * 1024 * 1024:
            raise ValueError()
        with Image.open(io.BytesIO(raw)) as image:
            if image.format not in {"JPEG", "PNG", "WEBP"} or image.width * image.height > 16_000_000:
                raise ValueError()
            if getattr(image, "is_animated", False):
                raise ValueError()
            ImageOps.exif_transpose(image).convert("RGB").save(path, "PNG")
            return image.width * image.height
    except (ValueError, OSError, Image.DecompressionBombError):
        raise HTTPException(400, "Invalid or oversized image")


@app.get("/v1/diagnostics")
async def diagnostics(request: Request):
    auth(request)
    return await gpu.diagnostics()


@app.post("/v1/images/face-swap")
async def swap(request: Request):
    auth(request)
    return await run_swap(request)


@managed_job
async def run_swap(request):
    if slot.locked():
        raise HTTPException(429, "GPU busy", headers={"Retry-After": "5"})
    async with slot:
        data = await read_body(request)
        if data.get("consent") is not True:
            raise HTTPException(400, "Confirm permission from the depicted people")
        if data.get("model", MODEL) != MODEL:
            raise HTTPException(400, "Unsupported model")
        with tempfile.TemporaryDirectory(prefix="swap-", dir=ROOT / "tmp") as directory:
            path = Path(directory)
            source, target, output = (path / name for name in ("source.png", "target.png", "result.png"))
            pixels = save_image(data.get("source_image"), source)
            pixels += save_image(data.get("target_image"), target)
            sample = await asyncio.to_thread(collect_resources, path)
            free = sample["gpu"].get("memoryFreeMiB")
            ram, disk = sample["ram"].get("availableBytes"), sample["disk"].get("freeBytes")
            workspace = pixels * 3 * 4  # RGB float buffers
            if (ram is not None and ram < workspace) or (disk is not None and disk < pixels * 3):
                raise HTTPException(507, "Insufficient swap workspace for these images")
            strategy = memory_strategy(free, workspace)
            gpu.metrics.update(requestedProvider="cuda", memoryStrategy=strategy)
            command = [sys.executable, str(SOURCE / "facefusion.py"), "headless-run",
                       "--source-paths", str(source), "--target-path", str(target),
                       "--output-path", str(output), "--jobs-path", str(path / "jobs"),
                       "--temp-path", str(path / "temp"),
                       "--processors", "face_swapper", "--face-swapper-model", MODEL,
                       "--face-swapper-pixel-boost", "512x512", "--face-selector-mode", "one",
                       "--execution-providers", "cuda", "--video-memory-strategy", strategy]
            # The unmodified upstream CLI must succeed; no fallback that bypasses checks.
            process = await asyncio.create_subprocess_exec(*command, cwd=SOURCE,
                       env={**os.environ, "CURL_HOME": str(ROOT / "offline")},
                       stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                       start_new_session=True)
            gpu.state(MODEL, "PROCESSING", process.pid)
            try:
                await asyncio.wait_for(process.wait(), timeout=240)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                await process.wait()
                raise HTTPException(504, "FaceFusion timed out or was interrupted")
            finally:
                gpu.state(MODEL, "IDLE")
            if process.returncode or not output.is_file():
                raise HTTPException(422, "FaceFusion could not process the input or rejected it")
            # Label the modified image visibly and remove source metadata.
            from PIL import ImageDraw
            with Image.open(output) as image:
                result = image.convert("RGB")
                draw = ImageDraw.Draw(result)
                label = "AI FACE SWAP"
                box = draw.textbbox((0, 0), label)
                w, h = box[2] - box[0] + 12, box[3] - box[1] + 12
                x, y = max(0, result.width - w), max(0, result.height - h)
                draw.rectangle((x, y, result.width, result.height), fill="black")
                draw.text((x+5, y+3), label, fill="white")
                buffer = io.BytesIO()
                result.save(buffer, "PNG")
            return {"data": [{"b64_json": base64.b64encode(buffer.getvalue()).decode()}],
                    "model": MODEL, "ai_modified": True}
