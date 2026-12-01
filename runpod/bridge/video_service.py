"""Queued video jobs for ComfyUI. Shares the image service's single GPU slot."""
from __future__ import annotations

import asyncio
import io
import math
import logging
import os
import re
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from comfy_client import ComfyClient, MAX_VIDEO_BYTES
from errors import BridgeError
from imaging import load_upload
from settings import Settings
from video_models import VideoModelSpec
from workflows import build_wan_video_workflow

log = logging.getLogger("bridge.video")
_SIZE_RE = re.compile(r"^(\d{2,5})x(\d{2,5})$")
_JOB_ID_RE = re.compile(r"^[0-9a-f-]{36}$")
_VIDEO_MIME = {
    b"ftyp": "video/mp4",
    b"\x1aE\xdf\xa3": "video/webm",
}
MAX_VIDEO_PROMPT_CHARS = 8000
MAX_VIDEO_REFERENCE_BYTES = 12 * 1024 * 1024


def _model_options(schema: dict, node: str, field: str) -> set[str]:
    info = schema.get(node, schema) if isinstance(schema, dict) else {}
    inputs = info.get("input") if isinstance(info, dict) else {}
    for section in ("required", "optional"):
        value = (inputs.get(section) or {}).get(field) if isinstance(inputs, dict) else None
        if isinstance(value, (list, tuple)) and len(value) > 1 and isinstance(value[1], dict):
            options = value[1].get("options")
            if isinstance(options, list):
                return {x for x in options if isinstance(x, str)}
        if isinstance(value, (list, tuple)) and value and isinstance(value[0], list):
            return {x for x in value[0] if isinstance(x, str)}
    return set()


def _video_mime(data: bytes) -> str:
    if len(data) >= 8 and data[4:8] == b"ftyp":
        return "video/mp4"
    if data.startswith(b"\x1aE\xdf\xa3"):
        return "video/webm"
    raise BridgeError(502, "invalid_video_output", "ComfyUI ส่งไฟล์ที่ไม่ใช่วิดีโอ MP4/WebM")


class VideoService:
    def __init__(self, settings: Settings, comfy: ComfyClient, image_service: Any,
                 models: dict[str, VideoModelSpec], *, output_dir: Path | None = None):
        self.s = settings
        self.comfy = comfy
        self.image_service = image_service
        self.models = models
        self.output_dir = Path(output_dir or tempfile.mkdtemp(prefix="ai-code-chat-video-"))
        self.output_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.jobs: dict[str, dict] = {}
        self.tasks: set[asyncio.Task] = set()
        # วินาทีต่อ (วินาทีวิดีโอ x fps x พิกเซล) ที่เรียนรู้จากงานก่อนหน้า; ค่าเริ่มต้น ~5 นาทีสำหรับ 5 วิ 1280x704
        self.sec_per_work = 300.0 / (5 * 24 * 1280 * 704)

    async def available_models(self) -> list[dict]:
        if not self.models:
            return []
        required_nodes = (
            "UNETLoader", "CLIPLoader", "VAELoader", "ModelSamplingSD3",
            "CLIPTextEncode", "Wan22ImageToVideoLatent", "KSampler",
            "VAEDecode", "CreateVideo", "SaveVideo", "LoadImage",
        )
        try:
            results = await asyncio.gather(*(self.comfy.object_info(node) for node in required_nodes))
        except BridgeError:
            return []
        schemas = dict(zip(required_nodes, results))
        if not all(isinstance(schema, dict) and node in schema for node, schema in schemas.items()):
            return []
        available = {
            "diffusion_model": _model_options(schemas["UNETLoader"], "UNETLoader", "unet_name"),
            "text_encoder": _model_options(schemas["CLIPLoader"], "CLIPLoader", "clip_name"),
            "vae": _model_options(schemas["VAELoader"], "VAELoader", "vae_name"),
        }
        output = []
        for model in self.models.values():
            if model.enabled and all(getattr(model, key) in names for key, names in available.items()):
                output.append({
                    "id": model.id, "object": "model", "created": 0, "owned_by": "local-comfyui",
                    "kind": "video", "display_name": model.display_name, "max_seconds": model.max_seconds,
                    "defaults": {"seconds": model.max_seconds},
                })
        return output

    def _cleanup(self) -> None:
        now = time.time()
        for job_id, job in list(self.jobs.items()):
            if job["status"] in {"queued", "processing"} or now - job["created_at"] < 900:
                continue
            if job.get("path"):
                try:
                    Path(job["path"]).unlink(missing_ok=True)
                except OSError:
                    pass
            self.jobs.pop(job_id, None)

    async def submit(self, fields: dict[str, str], reference: bytes | None) -> dict:
        self._cleanup()
        outstanding = sum(job["status"] in {"queued", "processing"} for job in self.jobs.values())
        if outstanding >= self.s.queue_max + 1:
            raise BridgeError(429, "queue_full", "คิวสร้างวิดีโอเต็ม ลองใหม่ภายหลัง", {"Retry-After": "30"})
        model_id = str(fields.get("model") or "").strip()
        model = self.models.get(model_id)
        if model is None or not model.enabled:
            raise BridgeError(400, "model_not_found", "ไม่รู้จักโมเดลวิดีโอนี้ (ดึงรายการจาก GET /v1/models)")
        prompt = str(fields.get("prompt") or "").strip()
        if not prompt:
            raise BridgeError(400, "invalid_parameter", "ต้องระบุ prompt")
        if len(prompt) > MAX_VIDEO_PROMPT_CHARS:
            raise BridgeError(400, "invalid_parameter", "prompt ยาวเกินกำหนด")
        negative = str(fields.get("negative_prompt") or "").strip()[:2000]
        try:
            seconds = int(fields.get("seconds") or model.max_seconds)
            seed = int(fields.get("seed") or 0)
        except (TypeError, ValueError):
            raise BridgeError(400, "invalid_parameter", "seconds/seed ต้องเป็นจำนวนเต็ม")
        if not 1 <= seconds <= model.max_seconds:
            raise BridgeError(400, "invalid_parameter", f"โมเดลนี้รองรับวิดีโอ 1–{model.max_seconds} วินาที")
        if not 0 <= seed <= 4_294_967_295:
            raise BridgeError(400, "invalid_parameter", "seed อยู่นอกช่วงที่รองรับ")
        size = str(fields.get("size") or "1280x720")
        match = _SIZE_RE.fullmatch(size)
        if not match:
            raise BridgeError(400, "invalid_parameter", "size ต้องอยู่ในรูปแบบ กว้างxสูง")
        width, height = map(int, match.groups())
        if width < 640 or height < 640 or width > 1280 or height > 1280 or width * height > 1_200_000:
            raise BridgeError(400, "invalid_parameter", "ขนาดวิดีโอเกินช่วงที่ Wan 2.2 5B รองรับ")
        # The native Wan workflow expects dimensions divisible by 16.
        width, height = (width // 16) * 16, (height // 16) * 16
        if reference is not None and len(reference) > MAX_VIDEO_REFERENCE_BYTES:
            raise BridgeError(413, "file_too_large", "ภาพอ้างอิงใหญ่เกิน 12 MB")

        job_id = str(uuid.uuid4())
        self.jobs[job_id] = {
            "id": job_id, "status": "queued", "progress": 0, "created_at": time.time(),
            "error": "", "path": "", "mime": "", "model": model_id,
        }
        task = asyncio.create_task(self._run(job_id, model, prompt, negative, seed, seconds, width, height, reference))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return {"id": job_id, "object": "video", "status": "queued", "progress": 0}

    async def _run(self, job_id: str, model: VideoModelSpec, prompt: str, negative: str,
                   seed: int, seconds: int, width: int, height: int, reference: bytes | None) -> None:
        job = self.jobs[job_id]
        job["status"] = "processing"
        job["progress"] = 5
        deadline = time.monotonic() + 30 * 60
        slot = None
        prompt_id = None
        try:
            slot = await self.image_service.acquire_gpu_slot(deadline)
            await self.comfy.activate_model(model.id)
            image_name = None
            if reference is not None:
                image = load_upload(reference, self.s, "image")
                image = ImageOps.pad(image.convert("RGB"), (width, height), method=Image.Resampling.LANCZOS, color=(0, 0, 0))
                buf = io.BytesIO()
                image.save(buf, format="PNG")
                image_name = await self.comfy.upload_image(f"bridge_video_{job_id[:8]}.png", buf.getvalue())
            workflow = build_wan_video_workflow(
                model, prompt=prompt, negative=negative, seed=seed,
                seconds=seconds, width=width, height=height, image_name=image_name,
                filename_prefix=f"bridge/video_{job_id[:8]}",
            )
            prompt_id = await self.comfy.queue_prompt(workflow, "bridge-video-" + job_id[:12])
            job["progress"] = 10
            work = seconds * model.fps * width * height
            est = max(30.0, self.sec_per_work * work)
            t0 = time.monotonic()

            def on_poll(elapsed: float) -> None:
                # ComfyUI ไม่มี HTTP progress จึงประมาณจากเวลา (เข้าใกล้ 95% แต่ไม่ถึงจนกว่างานจะเสร็จจริง)
                r = elapsed / est
                job["progress"] = max(job["progress"], min(95, int(10 + 85 * (1 - math.exp(-1.6 * r)))))

            refs = await self.comfy.wait_for_video_result(prompt_id, max(1.0, deadline - time.monotonic()), on_poll)
            observed = time.monotonic() - t0
            if observed > 5 and work > 0:
                self.sec_per_work = 0.5 * self.sec_per_work + 0.5 * (observed / work)
            job["progress"] = 96
            data = await self.comfy.fetch_video(refs[0])
            if not data or len(data) > MAX_VIDEO_BYTES:
                raise BridgeError(413, "video_too_large", "วิดีโอผลลัพธ์ใหญ่เกิน 300 MB")
            mime = _video_mime(data)
            ext = "mp4" if mime == "video/mp4" else "webm"
            path = self.output_dir / f"{job_id}.{ext}"
            path.write_bytes(data)
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
            job.update(status="completed", progress=100, path=str(path), mime=mime)
        except asyncio.CancelledError:
            job.update(status="failed", error="ยกเลิกงานแล้ว")
            if prompt_id:
                await self.comfy.cancel(prompt_id)
            raise
        except Exception as exc:
            log.warning("video job %s failed (%s; code=%s)", job_id, type(exc).__name__, getattr(exc, "code", "internal"))
            code = getattr(exc, "code", "internal")
            job.update(status="failed", error=f"เจนวิดีโอไม่สำเร็จ [{code}] (ตรวจ Diagnostics)")
            if prompt_id:
                await self.comfy.cancel(prompt_id)
        finally:
            if slot is not None:
                self.image_service.release_gpu_slot(slot)

    def status(self, job_id: str) -> dict | None:
        self._cleanup()
        if not _JOB_ID_RE.fullmatch(job_id):
            return None
        job = self.jobs.get(job_id)
        if not job:
            return None
        return {
            "id": job_id, "object": "video", "status": job["status"],
            "progress": int(job.get("progress", 0)),
            **({"error": job["error"]} if job.get("error") else {}),
        }

    def result(self, job_id: str) -> dict | None:
        if not _JOB_ID_RE.fullmatch(job_id):
            return None
        job = self.jobs.get(job_id)
        if not job or job["status"] != "completed" or not job.get("path"):
            return None
        path = Path(job["path"])
        if path.parent != self.output_dir or not path.is_file():
            return None
        return {"path": path, "mime": job["mime"]}
