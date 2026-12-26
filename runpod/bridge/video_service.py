"""Queued video jobs for ComfyUI. Shares the image service's single GPU slot."""
from __future__ import annotations

import asyncio
import io
import json
import shutil
import math
import logging
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from comfy_client import ComfyClient, MAX_VIDEO_BYTES, _collect_videos
from errors import BridgeError, execution_error
from job_store import atomic_bytes, principal, TERMINAL, JOB_ID
from output_cleanup import cleanup_output
from gpu_control import managed_job
from resource_manager import MIB, ResourceManager, media_plan
from paint_policy import can_preload
from imaging import load_upload
from settings import Settings
from video_models import VideoModelSpec
from movie_workflows import WEHA, LOW, video_graph
from workflows import build_wan_video_workflow, build_sulphur_video_workflow, SULPHUR_ID, SULPHUR_LORA

log = logging.getLogger("bridge.video")


async def prepare_sampler(comfy, workflow, plan, width, height, frames, warm):
    """Gate the sampler only. Native Comfy may evict the encoder or VAE."""
    model = plan["model"]
    gpu = plan["resources"].get("gpu") or {}
    free = gpu.get("memoryFreeMiB") or 0
    total = gpu.get("memoryTotalMiB") or 0
    weights = (model.get("samplerBytes") or 0) / MIB
    # Allow 8 GiB plus space scaling with the decoded frame count. This
    # estimate never overrides the live tensor/free check in the node.
    guard = math.ceil(plan["reserve_vram_gib"] * 1024)
    headroom = guard + 8192 + math.ceil(width * height * frames * 64 / MIB)
    # Count host spill only on cold load. Already-resident weights are part
    # of the observed free-memory figures on both CPU and GPU.
    ram = (plan["resources"].get("ram") or {}).get("availableBytes")
    if not warm and free and ram is not None and model.get("found"):
        spill = max(0, model["sizeBytes"] - max(0, free - headroom) * MIB)
        if ram < spill + plan["ram_reserve_bytes"] + width * height * frames * 3:
            raise BridgeError(507, "system_ram_oom", "RAM ไม่พอสำหรับเฟรมวิดีโอและน้ำหนักที่เกิน VRAM")
    if (not can_preload(plan, warm) or not model.get("found") or not weights
            or headroom > 65536 or free < headroom or not total
            or (total if warm else free) < headroom + weights * 1.10):
        return False
    try:
        node = (await comfy.object_info("AICCVideoLoad"))["AICCVideoLoad"]
        expected = {"model": "MODEL", "positive": "CONDITIONING", "negative": "CONDITIONING",
                    "latent": "LATENT", "headroom_mib": "INT"}
        fields = node["input"]["required"]
        if node["output"] != ["MODEL"] or {k: v[0] for k, v in fields.items()} != expected:
            return False
    except (BridgeError, KeyError, IndexError, TypeError, AttributeError):
        return False
    # The model link must be downstream of ModelSamplingSD3 or LoraLoaderModelOnly.
    sulphur = model["id"] == SULPHUR_ID
    sampler = workflow["12" if sulphur else "8"]["inputs"]
    latent = workflow["15"]["inputs"]["latent_image"] if sulphur else sampler["latent_image"]
    workflow["90"] = {"class_type": "AICCVideoLoad", "inputs": {
        "model": sampler["model"], "positive": sampler["positive"], "negative": sampler["negative"],
        "latent": latent, "headroom_mib": headroom}}
    sampler["model"] = ["90", 0]
    return True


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
        self.output_dir = Path(output_dir or os.environ.get("VIDEO_JOB_DIR") or settings.job_dir.parent / "video-jobs").resolve()
        self.output_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.jobs: dict[str, dict] = {}
        self.tasks: set[asyncio.Task] = set()
        self.job_tasks: dict[str, asyncio.Task] = {}
        self.closing = False
        self.started = False
        self._load()

    def _persist(self, job):
        job["updated_at"] = time.time()
        atomic_bytes(self.output_dir / (job["id"] + ".json"), json.dumps(job, ensure_ascii=False).encode())

    def _load(self):
        for path in sorted(self.output_dir.glob("*.json"))[:self.s.job_max_records]:
            if path.is_symlink() or not JOB_ID.fullmatch(path.stem):
                continue
            try:
                if path.stat().st_size > 64 * 1024:
                    continue
                job = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(job, dict) or job.get("id") != path.stem or not isinstance(job.get("owner"), str):
                    continue
                if job.get("status") not in {"queued", "processing", *TERMINAL}:
                    continue
                if job.get("path") and job["path"] not in {job["id"] + ".mp4", job["id"] + ".webm"}:
                    continue
                if job.get("reference") and job["reference"] != job["id"] + ".reference.png":
                    continue
                self.jobs[job["id"]] = job
            except (OSError, ValueError, KeyError, TypeError):
                continue

    def _track(self, task, job_id=None):
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        if job_id:
            self.job_tasks[job_id] = task
            task.add_done_callback(lambda done: self.job_tasks.pop(job_id, None) if self.job_tasks.get(job_id) is done else None)
        return task

    async def start(self):
        # Called before image workers start. Never wait for our own recovered prompt
        # through _acquire(), which waits for an idle Comfy queue.
        if self.started:
            return
        # Re-read after the process ownership lock: a former worker may have
        # completed an atomic record write between construction and lock claim.
        self.jobs.clear()
        self._load()
        self.started = True
        for job in self.jobs.values():
            if job["status"] not in TERMINAL and not job.get("submission_started"):
                self._terminal(job, "failed", "executor_interrupted", "Bridge เริ่มใหม่ก่อนงานวิดีโอถูกส่ง; ไม่มีการสร้างซ้ำอัตโนมัติ")
            if job["status"] not in TERMINAL and job.get("submission_started"):
                slot = await asyncio.wait_for(self.image_service._slots.get(), self.s.job_cancel_timeout + 1)
                self._track(asyncio.create_task(self._recover(job, slot)), job["id"])
        self._cleanup()

    async def close(self):
        self.closing = True
        for _ in range(2):
            tasks = list(self.tasks)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def available_models(self) -> list[dict]:
        if not self.models:
            return []
        output = []
        for model in self.models.values():
            if not model.enabled:
                continue
            if model.id == SULPHUR_ID:
                graph = build_sulphur_video_workflow(model, prompt="test", negative="", seed=0,
                                                     seconds=1, width=640, height=640, image_name="test.png")
                required_nodes = tuple(dict.fromkeys(n["class_type"] for n in graph.values()))
                checks = (
                    ("CheckpointLoaderSimple", "ckpt_name", model.diffusion_model),
                    ("LTXAVTextEncoderLoader", "text_encoder", model.text_encoder),
                    ("LTXAVTextEncoderLoader", "ckpt_name", model.diffusion_model),
                    ("LTXVAudioVAELoader", "ckpt_name", model.vae),
                    ("LoraLoaderModelOnly", "lora_name", SULPHUR_LORA),
                )
            elif model.id == WEHA:
                graph = video_graph(model, prompt="test", negative="", seed=0, seconds=1,
                                    width=640, height=640, image_name="test.png")
                required_nodes = tuple(dict.fromkeys(n["class_type"] for n in graph.values()))
                checks = (("UNETLoader", "unet_name", model.diffusion_model),
                          ("UNETLoader", "unet_name", LOW),
                          ("CLIPLoader", "clip_name", model.text_encoder),
                          ("VAELoader", "vae_name", model.vae))
            elif model.id == "wan-2.2-ti2v-5b":
                required_nodes = ("UNETLoader", "CLIPLoader", "VAELoader", "ModelSamplingSD3",
                                  "CLIPTextEncode", "Wan22ImageToVideoLatent", "KSampler",
                                  "VAEDecode", "CreateVideo", "SaveVideo", "LoadImage")
                checks = (("UNETLoader", "unet_name", model.diffusion_model),
                          ("CLIPLoader", "clip_name", model.text_encoder),
                          ("VAELoader", "vae_name", model.vae))
            else:
                continue
            try:
                results = await asyncio.gather(*(self.comfy.object_info(node) for node in required_nodes))
            except BridgeError:
                continue
            schemas = dict(zip(required_nodes, results))
            if not all(isinstance(schema, dict) and node in schema for node, schema in schemas.items()):
                continue
            if not all(value in _model_options(schemas[node], node, field) for node, field, value in checks):
                continue
            output.append({
                "id": model.id, "object": "model", "created": 0, "owned_by": "local-comfyui",
                "kind": "video", "display_name": model.display_name, "max_seconds": model.max_seconds,
                "defaults": {"seconds": model.max_seconds},
            })
        return output

    def _safe_file(self, name):
        if not isinstance(name, str) or not name or Path(name).name != name or "\\" in name or ":" in name:
            return None
        path = self.output_dir / name
        if path.is_symlink() or not path.is_file():
            return None
        if path.stat().st_nlink != 1:
            return None
        return path

    def _remove_reference(self, job):
        path = self._safe_file(job.get("reference"))
        if path:
            path.unlink(missing_ok=True)
        job["reference"] = None

    def _terminal(self, job, status, code=None, message=None):
        self._remove_reference(job)
        job.update(status=status, stage=status, progress=100 if status == "completed" else None,
                   completed_at=time.time(), cleanup_pending=False, error=message or "", error_code=code)
        self._persist(job)

    def _cleanup(self) -> None:
        now = time.time()
        for job_id, job in list(self.jobs.items()):
            if job["status"] not in TERMINAL or now - float(job.get("completed_at") or job["created_at"]) < self.s.job_retention_seconds:
                continue
            for name in (job.get("path"), job.get("reference"), job_id + ".json"):
                path = self._safe_file(name)
                if path:
                    path.unlink(missing_ok=True)
            self.jobs.pop(job_id, None)

    def _space(self, extra=0, exclude=None):
        used = sum(p.stat().st_size for p in self.output_dir.iterdir() if p.is_file() and not p.is_symlink())
        reserve = sum(MAX_VIDEO_BYTES for job in self.jobs.values() if job["status"] not in TERMINAL and job["id"] != exclude)
        if used + reserve + extra > self.s.job_storage_max_bytes:
            raise BridgeError(507, "job_storage_full", "พื้นที่จัดเก็บผลวิดีโอถึงเพดานที่กำหนด")
        if shutil.disk_usage(self.output_dir).free < self.s.job_disk_reserve_bytes + reserve + extra:
            raise BridgeError(507, "disk_full", "SSD ไม่พอสำหรับผลวิดีโอและพื้นที่สำรอง")

    async def submit(self, fields: dict[str, str], reference: bytes | None, *, owner=None) -> dict:
        self._cleanup()
        outstanding = sum(job["status"] not in TERMINAL for job in self.jobs.values())
        images = getattr(self.image_service, "image_jobs", None)
        if images:
            outstanding += sum(job["status"] not in TERMINAL for job in images.store.records())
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
            raise BridgeError(400, "invalid_parameter", "ขนาดวิดีโอเกินช่วงที่รองรับ")
        # The native Wan workflow expects dimensions divisible by 16.
        alignment = 32 if model.id == SULPHUR_ID else 16
        width, height = (width // alignment) * alignment, (height // alignment) * alignment
        if model.id == WEHA and not reference:
            raise BridgeError(422, "missing_image", "เวหาต้องใช้ภาพเริ่มต้น")
        if reference is not None and len(reference) > MAX_VIDEO_REFERENCE_BYTES:
            raise BridgeError(413, "file_too_large", "ภาพอ้างอิงใหญ่เกิน 12 MB")

        if reference is not None:
            load_upload(reference, self.s, "image")  # reject malformed input before it enters the GPU queue
        if len(self.jobs) >= self.s.job_max_records:
            raise BridgeError(429, "job_storage_full", "จำนวนงานวิดีโอที่จัดเก็บถึงขีดจำกัด")
        self._space(MAX_VIDEO_BYTES + len(reference or b""))
        job_id = str(uuid.uuid4())
        record = {
            "id": job_id, "status": "queued", "stage": "queued", "progress": None, "created_at": time.time(),
            "error": "", "path": "", "mime": "", "model": model_id, "owner": owner or principal(None),
            "started_at": None, "completed_at": None, "prompt_id": None, "client_id": "bridge-video-" + job_id,
            "submission_started": False, "cancel_requested": False, "cleanup_pending": False,
            "reference": job_id + ".reference.png" if reference is not None else None,
        }
        if reference is not None:
            atomic_bytes(self.output_dir / record["reference"], reference)
        self._persist(record)
        self.jobs[job_id] = record
        self._track(asyncio.create_task(self._run(job_id, model, prompt, negative, seed, seconds, width, height)), job_id)
        return self.status(job_id, owner)

    def _stage(self, job, stage, progress=None):
        job.update(status="processing", stage=stage, progress=progress)
        self._persist(job)

    async def _save_result(self, job, refs):
        self._stage(job, "saving")
        data = await asyncio.wait_for(self.comfy.fetch_video(refs[0]), self.s.job_download_timeout)
        if not data or len(data) > MAX_VIDEO_BYTES:
            raise BridgeError(413, "video_too_large", "วิดีโอผลลัพธ์ใหญ่เกิน 300 MB")
        mime = _video_mime(data)
        ext = "mp4" if mime == "video/mp4" else "webm"
        self._space(len(data), exclude=job["id"])
        name = job["id"] + "." + ext
        atomic_bytes(self.output_dir / name, data)
        job.update(path=name, mime=mime)
        self._terminal(job, "completed")
        for ref in refs:
            cleanup_output(ref)

    async def _finish_after_quarantine(self, job):
        while not self.closing:
            try:
                queue = await self.comfy.queue_state()
                ids = [it[1] for it in [*(queue.get("queue_running") or []), *(queue.get("queue_pending") or [])]
                       if isinstance(it, (list, tuple)) and len(it) > 1]
                if not ids or job.get("prompt_id") and job["prompt_id"] not in ids:
                    self._terminal(job, job.get("pending_final", "failed"), job.get("pending_code"), job.get("pending_error"))
                    return
            except BridgeError:
                pass
            await asyncio.sleep(5)

    async def _cleanup_failed(self, job, slot, status, code, message):
        self.comfy.mark_model_unknown()
        pid = job.get("prompt_id")
        settled = not job.get("submission_started")
        if pid:
            try:
                settled = await asyncio.shield(self.comfy.cancel_and_wait(pid, self.s.job_cancel_timeout))
            except Exception:
                settled = False
        elif job.get("submission_started"):
            try:
                queue = await self.comfy.queue_state()
                settled = not (queue.get("queue_running") or queue.get("queue_pending"))
            except BridgeError:
                settled = False
        if settled:
            self._terminal(job, status, code, message)
            return False
        job.update(status="processing", stage="cleanup_pending", progress=None, cleanup_pending=True,
                   pending_final=status, pending_code=code, pending_error=message)
        if slot is not None:
            self.image_service._quarantine(slot, pid)
            self._track(asyncio.create_task(self._finish_after_quarantine(job)))
        try:
            self._persist(job)
        except (BridgeError, OSError):
            log.warning("video cleanup journal could not be updated; GPU slot remains quarantined")
        return slot is not None

    async def _recover(self, job, slot):
        quarantined = False
        try:
            if not job.get("prompt_id"):
                job["prompt_id"] = await self.comfy.find_client_prompt(job["client_id"])
                self._persist(job)
            pid = job.get("prompt_id")
            entry = await self.comfy.history(pid) if pid else None
            refs = _collect_videos(entry.get("outputs")) if isinstance(entry, dict) else []
            if refs and not job.get("cancel_requested"):
                await self._save_result(job, refs)
            else:
                quarantined = await self._cleanup_failed(job, slot, "cancelled" if job.get("cancel_requested") else "failed",
                                                        "executor_interrupted", "Bridge เริ่มใหม่ระหว่างงานวิดีโอ; ไม่สามารถกู้ sampling step เดิม")
        except asyncio.CancelledError:
            quarantined = await self._cleanup_failed(job, slot, "cancelled" if job.get("cancel_requested") else "failed",
                                                    "executor_interrupted", "กู้คืนงานวิดีโอถูกหยุด; ไม่เริ่ม sampling ใหม่")
        except Exception:
            quarantined = await self._cleanup_failed(job, slot, "failed", "executor_interrupted", "กู้ผลวิดีโอไม่สำเร็จหลัง Bridge เริ่มใหม่")
        finally:
            if not quarantined:
                self.image_service.release_gpu_slot(slot)

    async def _wait_video(self, job, deadline, observed):
        network_since = None
        resource = ResourceManager(storage_path=os.environ.get("STORAGE_PATH") or self.s.job_dir)
        last_sample = 0.0
        while True:
            now = time.monotonic()
            if now >= deadline:
                raise BridgeError(504, "processing_timeout", "งานวิดีโอเกินเวลาสูงสุดที่กำหนด")
            if now - last_sample >= 10:
                sample = await asyncio.to_thread(resource.sample)
                last_sample = now
                utilization = (sample.get("gpu") or {}).get("utilizationPercent")
                if utilization is not None and utilization > 0:
                    observed["last_signal"] = now
            stage_limit = self.s.job_load_timeout if job.get("stage") == "loading_model" else self.s.job_processing_timeout
            if now - observed["stage_started"] > stage_limit:
                raise BridgeError(504, "model_loading_timeout" if job.get("stage") == "loading_model" else "processing_timeout", "ขั้นตอนวิดีโอเกินเวลาที่กำหนด")
            if now - observed["last_signal"] > self.s.job_no_progress_timeout:
                raise BridgeError(504, "no_progress_timeout", "งานวิดีโอไม่มีสัญญาณความคืบหน้าเกินเวลาที่กำหนด")
            try:
                entry = await self.comfy.history(job["prompt_id"])
                network_since = None
            except BridgeError as exc:
                if exc.code not in {"comfyui_unavailable", "comfyui_error"}:
                    raise
                network_since = network_since or now
                if now - network_since > self.s.job_network_grace:
                    raise BridgeError(502, "network_failure", "ติดต่อ ComfyUI ไม่ได้เกินช่วงกู้คืนการเชื่อมต่อ") from exc
                await asyncio.sleep(min(self.s.poll_interval, 2))
                continue
            if isinstance(entry, dict):
                status = entry.get("status") or {}
                if status.get("status_str") == "error":
                    for item in status.get("messages") or []:
                        if isinstance(item, (list, tuple)) and len(item) > 1 and item[0] == "execution_error" and isinstance(item[1], dict):
                            raise execution_error(item[1])
                    raise BridgeError(502, "generation_failed", "ComfyUI สร้างวิดีโอไม่สำเร็จ")
                refs = _collect_videos(entry.get("outputs"))
                if refs:
                    return refs
                if status.get("completed"):
                    raise BridgeError(502, "no_video_produced", "ComfyUI ทำงานจบแต่ไม่มีไฟล์วิดีโอ")
            await asyncio.sleep(self.s.poll_interval)

    @managed_job
    async def _run(self, job_id: str, model: VideoModelSpec, prompt: str, negative: str,
                   seed: int, seconds: int, width: int, height: int) -> None:
        job = self.jobs[job_id]
        slot = None
        watcher = None
        quarantined = False
        try:
            slot = await self.image_service.acquire_gpu_slot(time.monotonic() + self.s.job_queue_timeout)
            job["started_at"] = time.time()
            deadline = time.monotonic() + self.s.job_max_seconds
            self._stage(job, "loading_model")
            resource = ResourceManager(storage_path=os.environ.get("STORAGE_PATH") or self.s.job_dir)
            plan = await asyncio.to_thread(resource.plan, model)
            media_plan(plan, width, height, frames=seconds * model.fps + 1)
            cold, released = await self.image_service.gpu.prepare_media(self.image_service, model, plan, (width, height))
            if cold is not False or released:
                # A prior image graph can occupy most of the device before /free.
                plan = await asyncio.to_thread(resource.plan, model)
                media_plan(plan, width, height, frames=seconds * model.fps + 1)
            self.image_service.gpu.metrics["queueSeconds"] = job["started_at"] - job["created_at"]
            image_name = None
            reference_path = self._safe_file(job.get("reference"))
            if reference_path:
                image = load_upload(reference_path.read_bytes(), self.s, "image")
                image = ImageOps.pad(image.convert("RGB"), (width, height), method=Image.Resampling.LANCZOS, color=(0, 0, 0))
                buf = io.BytesIO()
                image.save(buf, format="PNG")
                image_name = await self.comfy.upload_image(f"bridge_video_{slot}.png", buf.getvalue())
            builder = {SULPHUR_ID: build_sulphur_video_workflow, WEHA: video_graph}.get(model.id, build_wan_video_workflow)
            workflow = builder(model, prompt=prompt, negative=negative, seed=seed,
                                               seconds=seconds, width=width, height=height, image_name=image_name,
                                               filename_prefix=f"bridge/video_{job_id}")
            self.image_service.gpu.metrics["samplerPreloadRequested"] = await prepare_sampler(
                self.comfy, workflow, plan, width, height, seconds * model.fps + 1, cold is False)
            observed = {"last_signal": time.monotonic(), "stage_started": time.monotonic()}

            def on_event(event):
                data = event.get("data") or {}
                if not isinstance(data, dict) or data.get("prompt_id") and data["prompt_id"] != job.get("prompt_id"):
                    return
                if event.get("type") == "executing" and data.get("node") is not None:
                    node = str((workflow.get(str(data["node"])) or {}).get("class_type", ""))
                    stage = "loading_model" if "Loader" in node or node == "AICCVideoLoad" else "decoding" if "Decode" in node else "encoding" if "Encode" in node or node == "LoadImage" else "saving" if node == "SaveVideo" else "processing"
                    observed.update(last_signal=time.monotonic(), stage_started=time.monotonic())
                    self.image_service.gpu.state(model.id, "LOADING" if stage == "loading_model" else "PROCESSING")
                    self._stage(job, stage)
                elif event.get("type") == "progress":
                    value, maximum = data.get("value"), data.get("max")
                    if (isinstance(value, (int, float)) and isinstance(maximum, (int, float))
                            and math.isfinite(value) and math.isfinite(maximum) and maximum > 0 and 0 <= value <= maximum):
                        observed["last_signal"] = time.monotonic()
                        job.update(progress=round(value / maximum * 100, 1), progress_scope="sampler", step=value, total_steps=maximum)
                        self._persist(job)

            ready = asyncio.Event()
            watcher = asyncio.create_task(self.comfy.watch_events(job["client_id"], on_event, ready))
            try:
                await asyncio.wait_for(ready.wait(), 3.2)
            except asyncio.TimeoutError:
                pass
            job["submission_started"] = True
            self._persist(job)
            submission = asyncio.create_task(self.comfy.queue_prompt(workflow, job["client_id"]))
            try:
                job["prompt_id"] = await asyncio.shield(submission)
            except asyncio.CancelledError:
                try:
                    job["prompt_id"] = await asyncio.wait_for(asyncio.shield(submission), self.comfy.call_timeout + 5)
                except Exception:
                    job["prompt_id"] = await self.comfy.find_client_prompt(job["client_id"])
                self._persist(job)
                raise
            except BridgeError:
                job["prompt_id"] = await self.comfy.find_client_prompt(job["client_id"])
                self._persist(job)
                if not job["prompt_id"]:
                    raise BridgeError(502, "submission_unknown", "ไม่ยืนยันการส่งงานวิดีโอ; ไม่มีการสร้างซ้ำอัตโนมัติ")
            self._persist(job)
            refs = await self._wait_video(job, deadline, observed)
            self.comfy.note_model_completed(model.id)
            self.image_service.gpu.state(model.id, "READY")
            await self._save_result(job, refs)
        except asyncio.CancelledError:
            if slot is not None:
                self.image_service.gpu.state(model.id, "IDLE")
            status = "cancelled" if job.get("cancel_requested") else "failed"
            code = "cancelled" if job.get("cancel_requested") else "executor_interrupted"
            quarantined = await self._cleanup_failed(job, slot, status, code,
                                                     "ยกเลิกงานแล้ว" if status == "cancelled" else "Bridge หยุดระหว่างงานวิดีโอ; ไม่มีการเริ่ม sampling ใหม่อัตโนมัติ")
        except Exception as exc:
            code = getattr(exc, "code", "internal_error")
            if slot is not None:
                self.image_service.gpu.error(model.id, exc)
            log.warning("video job failed (%s; code=%s)", type(exc).__name__, code)
            quarantined = await self._cleanup_failed(job, slot, "failed", code, f"เจนวิดีโอไม่สำเร็จ [{code}] (ตรวจ Diagnostics)")
        finally:
            if watcher:
                watcher.cancel()
            # Terminal state is already observable. Return the settled GPU slot
            # before yielding to telemetry teardown or another cancellation.
            if slot is not None and not quarantined:
                self.image_service.release_gpu_slot(slot)
            if watcher:
                await asyncio.gather(watcher, return_exceptions=True)

    def _owned(self, job_id, owner):
        if not JOB_ID.fullmatch(job_id or ""):
            return None
        job = self.jobs.get(job_id)
        return job if job and job.get("owner") == (owner or principal(None)) else None

    def status(self, job_id: str, owner=None) -> dict | None:
        self._cleanup()
        job = self._owned(job_id, owner)
        if not job:
            return None
        elapsed = max(0, (job.get("completed_at") or time.time()) - job["created_at"])
        return {"id": job_id, "object": "video", "status": job["status"], "stage": job.get("stage"),
                "progress": job.get("progress"), "progress_scope": job.get("progress_scope"),
                "elapsed_seconds": round(elapsed, 3), "cleanup_pending": bool(job.get("cleanup_pending")),
                **({"error": job["error"], "error_code": job.get("error_code")} if job.get("error") else {})}

    async def cancel(self, job_id: str, owner=None) -> dict | None:
        job = self._owned(job_id, owner)
        if not job:
            return None
        if job["status"] not in TERMINAL and not job.get("cancel_requested"):
            job["cancel_requested"] = True
            self._persist(job)
            task = self.job_tasks.get(job_id)
            if task:
                task.cancel()
            elif not job.get("submission_started"):
                self._terminal(job, "cancelled", "cancelled", "ยกเลิกงานแล้ว")
        return self.status(job_id, owner)

    def result(self, job_id: str, owner=None) -> dict | None:
        self._cleanup()
        job = self._owned(job_id, owner)
        if not job or job["status"] != "completed":
            return None
        path = self._safe_file(job.get("path"))
        return {"path": path, "mime": job["mime"]} if path else None
