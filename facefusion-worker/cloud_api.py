from __future__ import annotations

import asyncio
import hmac
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Annotated

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

FACEFUSION_ROOT = Path(os.getenv("FACEFUSION_ROOT", "/facefusion")).resolve()
MAX_UPLOAD_BYTES = max(1, int(os.getenv("MAX_UPLOAD_MB", "128"))) * 1024 * 1024
MAX_JOB_SECONDS = max(60, int(os.getenv("MAX_JOB_SECONDS", "1200")))
EXECUTION_PROVIDER = os.getenv("FACEFUSION_EXECUTION_PROVIDER", "cuda").strip().lower()
ALLOWED_EXECUTION_PROVIDERS = {"cpu", "cuda", "tensorrt", "rocm", "migraphx", "directml", "coreml"}
ALLOWED_MODELS = {
    "alphaface_256",
    "blendswap_256",
    "ghost_1_256",
    "ghost_2_256",
    "ghost_3_256",
    "hififace_unofficial_256",
    "hyperswap_1a_256",
    "hyperswap_1b_256",
    "hyperswap_1c_256",
    "inswapper_128",
    "inswapper_128_fp16",
    "simswap_256",
    "simswap_unofficial_512",
    "uniface_256",
}
ALLOWED_PIXEL_BOOSTS = {"128x128", "256x256", "384x384", "512x512", "768x768", "1024x1024"}
ALLOWED_SELECTOR_MODES = {"reference", "one", "many"}
ALLOWED_SELECTOR_ORDERS = {
    "left-right", "right-left", "top-bottom", "bottom-top", "small-large", "large-small", "best-worst", "worst-best"
}
GPU_LOCK = asyncio.Lock()
STAGED = set()


def inference_env(model: str, work_dir: Path):
    if not os.getenv("RUNPOD_POD_ID"):
        return None
    # Run under GPU_LOCK on the first use of each selected model. Keep the original CLI's
    # .assets/models layout local and disable automatic provider downloads at inference.
    if model not in STAGED:
        env = {**os.environ, "AICC_LOCAL_ROOT": str(FACEFUSION_ROOT / ".assets"),
               "AICC_PROFILE": "ff-" + model}
        for key in ("FACEFUSION_API_KEY", "AICC_STATUS", "AICC_PIN_STORAGE"):
            env.pop(key, None)
        result = subprocess.run([sys.executable, "-u", "/opt/aicc-store/runpod/prepare.py", "--stage"], env=env)
        if result.returncode:
            raise HTTPException(503, "ตรวจพื้นที่จัดเก็บหรือไฟล์ FaceFusion ไม่ผ่าน ดู Worker log")
        STAGED.add(model)
    (work_dir / ".curlrc").write_text('proto = "-all"\n')
    env = {**os.environ, "CURL_HOME": str(work_dir)}
    for key in ("RUNPOD_API_KEY", "AICC_RUNPOD_READ_KEY", "HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "FACEFUSION_API_KEY"):
        env.pop(key, None)
    return env


app = FastAPI(title="AI-CODE-CHAT FaceFusion Cloud Worker", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)


def api_key_guard(x_api_key: Annotated[str | None, Header()] = None) -> None:
    expected = os.getenv("FACEFUSION_API_KEY", "").strip()
    if len(expected) < 32:
        raise HTTPException(status_code=503, detail="FACEFUSION_API_KEY ต้องมีอย่างน้อย 32 ตัวอักษร")
    if not x_api_key or not hmac.compare_digest(x_api_key, expected):
        raise HTTPException(status_code=401, detail="Access key ไม่ถูกต้อง")


def sniff_media(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return "video/mp4"
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm"
    return None


async def read_upload(upload: UploadFile, allowed: set[str]) -> tuple[bytes, str]:
    data = await upload.read(MAX_UPLOAD_BYTES + 1)
    if not data:
        raise HTTPException(status_code=400, detail="ไฟล์ว่างเปล่า")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail=f"ไฟล์ใหญ่เกิน {MAX_UPLOAD_BYTES // (1024 * 1024)} MB")
    mime = sniff_media(data)
    if mime not in allowed:
        raise HTTPException(status_code=415, detail="ชนิดไฟล์ไม่รองรับ หรือข้อมูลไฟล์ไม่ตรงกับนามสกุล")
    return data, mime


@app.get("/health")
def health() -> dict:
    return {"ok": True, "service": "facefusion-cloud-worker"}


@app.get("/v1/info", dependencies=[Depends(api_key_guard)])
def info() -> dict:
    gpu = False
    gpu_name = total = free = None
    try:
        result = subprocess.run(["nvidia-smi", "-i", "0", "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=5, check=False)
        if result.returncode == 0 and result.stdout.strip():
            label, capacity, available = result.stdout.strip().splitlines()[0].rsplit(",", 2)
            total, free = int(capacity), int(available)
            gpu_name = label[:120]
            gpu = True
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    return {
        "ok": True,
        "service": "facefusion-cloud-worker",
        "facefusion_version": os.getenv("FACEFUSION_VERSION", "3.9.2"),
        "execution_provider": EXECUTION_PROVIDER,
        "gpu_available": gpu,
        "gpu_name": gpu_name, "total_vram_mib": total, "free_vram_mib": free,
        "models": sorted(ALLOWED_MODELS),
        "max_upload_mb": MAX_UPLOAD_BYTES // (1024 * 1024),
        "video_targets": ["video/mp4", "video/webm"],
    }


@app.post("/v1/swap", dependencies=[Depends(api_key_guard)])
async def swap(
    source_face: Annotated[UploadFile, File()],
    target_media: Annotated[UploadFile, File()],
    face_swapper_model: Annotated[str, Form()] = "hyperswap_1a_256",
    face_selector_mode: Annotated[str, Form()] = "reference",
    face_selector_order: Annotated[str, Form()] = "large-small",
    face_swapper_pixel_boost: Annotated[str, Form()] = "256x256",
) -> FileResponse:
    if not (FACEFUSION_ROOT / "facefusion.py").is_file():
        raise HTTPException(status_code=503, detail="ไม่พบ FaceFusion runtime ใน Worker")
    if EXECUTION_PROVIDER not in ALLOWED_EXECUTION_PROVIDERS:
        raise HTTPException(status_code=500, detail="FACEFUSION_EXECUTION_PROVIDER ไม่ถูกต้อง")
    if face_swapper_model not in ALLOWED_MODELS:
        raise HTTPException(status_code=400, detail="FaceFusion model นี้ไม่อยู่ในรายการที่รองรับ")
    if face_selector_mode not in ALLOWED_SELECTOR_MODES:
        raise HTTPException(status_code=400, detail="face selector mode ไม่ถูกต้อง")
    if face_selector_order not in ALLOWED_SELECTOR_ORDERS:
        raise HTTPException(status_code=400, detail="face selector order ไม่ถูกต้อง")
    if face_swapper_pixel_boost not in ALLOWED_PIXEL_BOOSTS:
        raise HTTPException(status_code=400, detail="pixel boost ไม่ถูกต้อง")

    face_data, face_mime = await read_upload(source_face, {"image/png", "image/jpeg", "image/webp"})
    target_data, target_mime = await read_upload(target_media, {"image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm"})
    suffixes = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4", "video/webm": ".webm"}

    work_dir = Path(tempfile.mkdtemp(prefix="aicc-facefusion-"))
    source_path = work_dir / ("source" + suffixes[face_mime])
    target_path = work_dir / ("target" + suffixes[target_mime])
    output_path = work_dir / ("result" + suffixes[target_mime])
    source_path.write_bytes(face_data)
    target_path.write_bytes(target_data)

    command = [
        sys.executable,
        "facefusion.py",
        "headless-run",
        "--source-paths", str(source_path),
        "--target-path", str(target_path),
        "--output-path", str(output_path),
        "--processors", "face_swapper",
        "--face-swapper-model", face_swapper_model,
        "--face-swapper-pixel-boost", face_swapper_pixel_boost,
        "--face-selector-mode", face_selector_mode,
        "--face-selector-order", face_selector_order,
        "--execution-providers", EXECUTION_PROVIDER,
        "--log-level", "info",
    ]

    acquired = False
    try:
        # FaceFusion model loading/inference is serialized to protect a single GPU from OOM.
        await GPU_LOCK.acquire()
        acquired = True
        free = (await asyncio.to_thread(info))["free_vram_mib"]
        video = target_mime.startswith("video/")
        if shutil.disk_usage(work_dir).free < len(target_data) * (2 if video else 1):
            raise HTTPException(507, "พื้นที่ไม่พอสำหรับผลลัพธ์และไฟล์ชั่วคราว")
        if EXECUTION_PROVIDER in {"cuda", "tensorrt"}:
            strategy = "strict" if free is None or free < (6144 if video else 4096) else "moderate"
            command.extend(["--video-memory-strategy", strategy])
        env = await asyncio.to_thread(inference_env, face_swapper_model, work_dir)
        process = await asyncio.create_subprocess_exec(
            *command,
            cwd=str(FACEFUSION_ROOT), env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), timeout=MAX_JOB_SECONDS)
        except asyncio.TimeoutError:
            process.kill()
            await process.communicate()
            raise HTTPException(status_code=504, detail=f"FaceFusion ใช้เวลาเกิน {MAX_JOB_SECONDS} วินาที")

        if process.returncode != 0:
            detail = (output or b"").decode("utf-8", errors="replace")[-1800:].strip()
            raise HTTPException(status_code=502, detail="FaceFusion ประมวลผลไม่สำเร็จ" + (f": {detail}" if detail else ""))
        if not output_path.is_file() or output_path.stat().st_size == 0:
            raise HTTPException(status_code=502, detail="FaceFusion ไม่ได้สร้างไฟล์ผลลัพธ์")

        result_mime = target_mime
        return FileResponse(
            path=str(output_path),
            media_type=result_mime,
            filename=output_path.name,
            background=BackgroundTask(shutil.rmtree, work_dir, ignore_errors=True),
        )
    except HTTPException:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise
    except Exception as exc:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise HTTPException(status_code=502, detail=f"Worker error: {str(exc)[:300]}") from exc
    finally:
        if acquired:
            GPU_LOCK.release()
