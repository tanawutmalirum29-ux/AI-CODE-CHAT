"""Image API Bridge — ให้ Studio ของ AI-CODE-CHAT คุยกับ ComfyUI ผ่านรูปแบบ OpenAI Images API

  GET  /health                (ไม่ต้องใช้ Key)
  GET  /v1/models
  POST /v1/images/generations (JSON)
  POST /v1/images/edits       (multipart: image / image[], mask?, prompt, ...)

รัน:  python main.py   (อ่านค่าจาก ENV — ดู settings.py)
"""
from __future__ import annotations

import base64
import io
import json
import logging
import math
import os
import re
import secrets
import tempfile
import time
import asyncio
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from PIL import Image
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.requests import Request as StarletteRequest

from pod_pair import register_pairing, installation
from auth import verify_bearer
from comfy_client import ComfyClient
from errors import BridgeError
from models_config import load_models
from params import parse_request
from service import ImageService
from settings import Settings
from diagnostics import DiagnosticsState, collect_bridge_diagnostics
from video_models import load_video_models
from video_service import VideoService
from image_jobs import ImageJobs
from job_store import principal
from chat_jobs import Chats
from direct_images import register_direct_images

log = logging.getLogger("bridge")
JSON_BODY_LIMIT = 256 * 1024
MAX_MODERATION_IMAGE_BYTES = 20 * 1024 * 1024
MAX_MODERATION_VIDEO_BYTES = 40 * 1024 * 1024
MODERATION_BODY_LIMIT = 56 * 1024 * 1024
MAX_MODERATION_VIDEO_SECONDS = 60


def _score_video(video_bytes: bytes, detector: Any, threshold: float) -> tuple[float, int, float]:
    import imageio_ffmpeg

    temp_path = ""
    reader = None
    try:
        with tempfile.NamedTemporaryFile(prefix="bridge-moderation-", suffix=".video", delete=False) as temp:
            temp.write(video_bytes)
            temp_path = temp.name
        reader = imageio_ffmpeg.read_frames(temp_path, pix_fmt="rgb24")
        metadata = next(reader)
        width, height = metadata.get("size", (0, 0))
        fps = float(metadata.get("fps") or 0)
        duration = float(metadata.get("duration") or 0)
        if not width or not height or width * height > 50_000_000 or fps <= 0:
            raise BridgeError(400, "invalid_moderation_video", "วิดีโอสำหรับตรวจความปลอดภัยไม่ถูกต้อง")
        if duration <= 0 or duration > MAX_MODERATION_VIDEO_SECONDS:
            raise BridgeError(413, "moderation_video_too_long", "วิดีโอยาวเกิน 60 วินาที")
        frame_step = max(1, round(fps))
        maximum = 0.0
        sampled = 0
        for index, frame in enumerate(reader):
            if index % frame_step:
                continue
            if len(frame) != width * height * 3:
                raise BridgeError(503, "moderation_unavailable", "อ่านเฟรมวิดีโอไม่สำเร็จ")
            image = Image.frombytes("RGB", (width, height), frame)
            result = detector.classify(image)
            score = float(getattr(result, "nsfw", result))
            if not math.isfinite(score) or score < 0 or score > 1:
                raise BridgeError(503, "moderation_unavailable", "ผลตรวจภาพไม่ถูกต้อง")
            maximum = max(maximum, score)
            sampled += 1
            if score >= threshold or sampled >= MAX_MODERATION_VIDEO_SECONDS + 1:
                break
        if not sampled:
            raise BridgeError(503, "moderation_unavailable", "ไม่พบเฟรมสำหรับตรวจวิดีโอ")
        return maximum, sampled, duration
    except BridgeError:
        raise
    except Exception:
        raise BridgeError(503, "moderation_unavailable", "ตรวจวิดีโอไม่สำเร็จ")
    finally:
        if reader is not None:
            try:
                reader.close()
            except Exception:
                pass
        if temp_path:
            try:
                os.unlink(temp_path)
            except OSError:
                pass


def _err(e: BridgeError) -> JSONResponse:
    return JSONResponse(e.to_body(), status_code=e.status, headers=e.headers)


async def read_capped(request: Request, cap: int) -> bytes:
    """อ่านเนื้อหาคำขอแบบจำกัดขนาด (ทั้งจาก Content-Length และจากข้อมูลที่ไหลเข้ามาจริง)"""
    cl = request.headers.get("content-length")
    if cl:
        try:
            if int(cl) > cap:
                raise BridgeError(413, "request_too_large", "คำขอมีขนาดใหญ่เกินกำหนด")
        except ValueError:
            raise BridgeError(400, "bad_request", "Content-Length ไม่ถูกต้อง")
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > cap:
            raise BridgeError(413, "request_too_large", "คำขอมีขนาดใหญ่เกินกำหนด")
        chunks.append(chunk)
    return b"".join(chunks)


def create_app(settings: Settings | None = None, *, comfy: ComfyClient | None = None, classifier: Any | None = None) -> FastAPI:
    s = settings or Settings.from_env()
    default_model, models = load_models(s.models_config)
    comfy = comfy or ComfyClient(s.comfy_url, call_timeout=s.comfy_call_timeout, poll_interval=s.poll_interval)
    svc = ImageService(s, comfy, default_model, models)
    duo = os.environ.get("AICC_PROFILE") == "duo"
    if duo:
        from mali_runtime import Mali, MODEL, PAINTER
        svc.mali = Mali(comfy, s, svc.gpu)
        chats = Chats(svc.mali.base, svc)
    video_models = {} if duo else load_video_models(s.models_config)
    video_svc = VideoService(s, comfy, svc, video_models)

    image_jobs = ImageJobs(s, svc)
    svc.image_jobs = image_jobs
    svc.video_service = video_svc

    @asynccontextmanager
    async def lifespan(app):
        try:
            image_jobs._lock_process()
        except Exception:
            image_jobs.store.close()
            raise
        try:
            if duo:
                await chats.start_control()
            await video_svc.start()
            await image_jobs.start()
            yield
        finally:
            try:
                if duo:
                    await chats.close()
                await image_jobs.close(release_lock=False)
                await video_svc.close()
                for task in list(svc._cleanup_tasks):
                    task.cancel()
                await asyncio.gather(*svc._cleanup_tasks, return_exceptions=True)
                if duo:
                    await svc.mali.stop()
            finally:
                image_jobs.release_lock()

    app = FastAPI(title="AI-CODE-CHAT Image Bridge", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    register_pairing(app, s.port, "combo" if duo else "studio", s.api_key)
    app.state.service = svc
    app.state.video_service = video_svc
    app.state.image_jobs = image_jobs
    app.state.settings = s
    app.state.nsfw_classifier = classifier
    diagnostic_secrets = tuple(value for key, value in __import__("os").environ.items()
                                if value and any(tag in key.upper() for tag in ("KEY", "SECRET", "TOKEN", "PASSWORD", "CREDENTIAL")))
    app.state.diagnostics = DiagnosticsState(secrets=(*diagnostic_secrets, s.api_key))

    @app.middleware("http")
    async def collect_request_timing(request: Request, call_next):
        started = time.monotonic()
        response = await call_next(request)
        path = request.url.path
        if path in {"/v1/images/generations", "/v1/images/edits"}:
            kind = "edits" if path.endswith("/edits") else "image"
            app.state.diagnostics.timing(kind, (time.monotonic() - started) * 1000, response.status_code)
        elif path.startswith("/v1/images/jobs"):
            app.state.diagnostics.timing("image_jobs", (time.monotonic() - started) * 1000, response.status_code)
        return response

    @app.exception_handler(BridgeError)
    async def _bridge_error(request: Request, e: BridgeError):
        app.state.diagnostics.error(e.code, request.url.path.rsplit("/", 1)[-1],
                                    getattr(e, "diagnostic_message", "") or e.message, secret=s.api_key)
        return _err(e)

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_: Request, e: StarletteHTTPException):
        if _.url.path.startswith("/v1/chat/"):
            return _err(BridgeError(e.status_code, "chat_error", str(e.detail)))
        return _err(BridgeError(e.status_code, "http_error", "ไม่พบ endpoint หรือไม่รองรับเมธอดนี้"))

    @app.exception_handler(Exception)
    async def _unexpected(_: Request, e: Exception):
        app.state.diagnostics.error("internal_error", "server", type(e).__name__, secret=s.api_key)
        log.error("unhandled Bridge exception type=%s (details omitted)", type(e).__name__)
        return _err(BridgeError(500, "internal_error", "เกิดข้อผิดพลาดภายใน Bridge"))

    def authed(request: Request) -> None:
        verify_bearer(request.headers.get("authorization"), s.api_key)

    @app.get("/health")
    async def health():
        return {**installation(), "status": "ok", "comfyui": await comfy.ping()}

    @app.get("/v1/models")
    async def list_models(request: Request):
        authed(request)
        data = [*(await svc.list_models()), *(await video_svc.available_models())]
        if duo:
            data.append({"id": MODEL, "type": "chat", "object": "model", "owned_by": "llama.cpp",
                         "vision": True, "runtime_context_length": svc.mali.context,
                         "capabilities": ["chat", "vision", "mali_paint", "mali_turn", "paint_options", "duo_focus_v1", "chat_jobs_v1", "mali_context_v1"]})
        return {"object": "list", "data": data}

    if duo:
        chats.register(app, authed)

    @app.get("/v1/diagnostics")
    async def diagnostics(request: Request):
        authed(request)
        try:
            if request.query_params.get("live") == "1":
                result = await svc.gpu.diagnostics()
                result["queue"] = {"waiting": svc.waiting, "freeSlots": svc.free_slots}
                result["adaptive"] = {"loadedModel": getattr(comfy, "_loaded_model_id", None)}
            else:
                result = await collect_bridge_diagnostics(s, comfy, svc, app.state.diagnostics)
            return JSONResponse(result, headers={"Cache-Control": "no-store"})
        except Exception as exc:  # diagnostics is best-effort and must never crash the Bridge
            app.state.diagnostics.error("diagnostics_partial", "diagnostics", type(exc).__name__, secret=s.api_key)
            return JSONResponse({"status": "partial", "errorCode": type(exc).__name__}, headers={"Cache-Control": "no-store"})

    def job_owner(request: Request) -> str:
        authed(request)
        return principal(request.headers.get("x-bridge-owner"))

    register_direct_images(app, s, image_jobs, job_owner, read_capped)

    @app.get("/v1/capabilities")
    async def capabilities(request: Request):
        authed(request)
        return JSONResponse({"object": "bridge.capabilities", "protocol": "ai-code-chat.image-jobs.v1",
            "image_jobs": {"version": 1, "submit": "/v1/images/jobs", "edits": "/v1/images/jobs/edits",
                           "idempotency": True, "studio_direct": 1, "owner_header": "X-Bridge-Owner",
                           "retention_seconds": s.job_retention_seconds,
                           "key_retention_seconds": s.job_key_retention_seconds,
                           "max_job_seconds": s.job_max_seconds, "queue_timeout_seconds": s.job_queue_timeout},
            "paint_performance": {"modes": ["auto", "maximum_speed", "maximum_quality", "low_vram",
                                            "cost_efficient", "stability", "custom"], "reserve_gib": [0.5, 16]},
            "memory_management": {"default": "auto", "modes": ["auto", "maximum_compatibility", "balanced", "maximum_performance"],
                                  "vae_tiling": "explicit_opt_in", "runtime_cli_changes_require_restart": True}},
            headers={"Cache-Control": "no-store"})

    @app.get("/v1/images/jobs/by-key/{key}")
    async def image_by_key(key: str, request: Request):
        return JSONResponse(image_jobs.by_key(key, job_owner(request)), headers={"Cache-Control": "no-store"})

    # Short-lived, read-only grants are local to this Bridge process. The
    # browser sends a ticket in the body so it never appears in URL logs.
    monitors: dict[str, tuple[float, str, str, str]] = {}

    @app.get("/v1/images/jobs/{job_id}")
    async def image_status(job_id: str, request: Request):
        owner = job_owner(request)
        job = image_jobs.get(job_id, owner)
        origin = request.headers.get("x-studio-progress-origin", "")
        if (re.fullmatch(r"https://[a-zA-Z0-9.-]{1,253}(:[0-9]{1,5})?", origin)
                and job["status"] not in {"completed", "failed", "cancelled"}):
            now = time.monotonic()
            while monitors:
                first = next(iter(monitors))
                if monitors[first][0] > now and len(monitors) < 512:
                    break
                del monitors[first]
            ticket = secrets.token_urlsafe(32)
            monitors[ticket] = (now + 120, origin, job_id, owner)
            job["progress_ticket"] = ticket
        return JSONResponse(job, headers={"Cache-Control": "no-store", "Retry-After": "2"})

    @app.post("/v1/images/progress")
    async def image_progress(request: Request):
        ticket = (await read_capped(request, 64)).decode("ascii", errors="replace")
        grant = monitors.get(ticket)
        if not grant or grant[0] <= time.monotonic() or grant[1] != request.headers.get("origin"):
            return JSONResponse({}, status_code=403, headers={"Cache-Control": "no-store"})
        _, origin, job_id, owner = grant
        job = image_jobs.get(job_id, owner)
        if job["status"] in {"completed", "failed", "cancelled"}:
            del monitors[ticket]
        return JSONResponse({key: job[key] for key in ("status", "stage", "progress")},
                            headers={"Cache-Control": "no-store", "Access-Control-Allow-Origin": origin, "Vary": "Origin"})

    @app.get("/v1/images/jobs/{job_id}/result")
    async def image_result(job_id: str, request: Request):
        owner = job_owner(request)
        # SQLite owner check stays in the event-loop thread; file data is bounded.
        return JSONResponse(image_jobs.result(job_id, owner), headers={"Cache-Control": "no-store"})

    @app.get("/v1/images/jobs/{job_id}/content/{index}")
    async def image_content(job_id: str, index: int, request: Request):
        path = image_jobs.result_path(job_id, job_owner(request), index)
        return FileResponse(path, media_type="image/png", filename=f"{job_id}-{index}.png", headers={"Cache-Control": "no-store"})

    @app.delete("/v1/images/jobs/{job_id}")
    @app.post("/v1/images/jobs/{job_id}/cancel")
    async def image_cancel(job_id: str, request: Request):
        result = await image_jobs.cancel(job_id, job_owner(request))
        return JSONResponse(result, status_code=202 if result["status"] not in {"cancelled", "completed", "failed"} else 200,
                            headers={"Cache-Control": "no-store"})

    @app.post("/v1/images/jobs")
    @app.post("/v1/images/jobs/mali")
    @app.post("/v1/images/jobs/mali/turn")
    @app.post("/v1/images/jobs/mali/choose")
    @app.post("/v1/images/jobs/edits")
    async def image_submit(request: Request):
        owner = job_owner(request)
        options = request.url.path.endswith("/mali/choose")
        turn = options or request.url.path.endswith("/mali/turn")
        if request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
            req = await parse_edit(request)
        else:
            if request.url.path.endswith("/edits"):
                raise BridgeError(415, "unsupported_media_type", "ต้องส่งเป็น multipart/form-data")
            raw = await read_capped(request, JSON_BODY_LIMIT)
            try:
                body = json.loads(raw or b"null")
            except ValueError:
                raise BridgeError(400, "invalid_json", "เนื้อหาต้องเป็น JSON")
            if not isinstance(body, dict):
                raise BridgeError(400, "invalid_json", "เนื้อหาต้องเป็น JSON object")
            if turn and {"image", "images", "image[]", "mask", "useReference"} & body.keys():
                raise BridgeError(415, "unsupported_media_type", "ส่งภาพอ้างอิงเป็นไฟล์ image ผ่าน multipart/form-data")
            req = parse_request(body, s)
        if turn or request.url.path.endswith("/mali"):
            if not duo:
                raise BridgeError(409, "duo_required", "กรุณาติดตั้งชุดมะลิ + พู่กัน (duo)")
            mode = request.headers.get("x-mali-mode", "auto") if options else "auto"
            if mode in ("focus", "inpaint") and len(req.images) != 1:
                raise BridgeError(400, "missing_reference", "การเลือกจุดแก้ต้องใช้ภาพต้นฉบับหนึ่งภาพ")
            if mode == "inpaint" and request.headers.get("x-fictional-adult-only") != "1":
                raise BridgeError(400, "missing_consent", "กรุณายืนยันข้อกำหนดการใช้งาน Mask")
            if (req.n != 1 or req.model not in (None, PAINTER) or (req.mask is not None) != (mode == "inpaint")
                    or len(req.images) > (1 if turn else 0)):
                raise BridgeError(400, "invalid_request", "พู่กันสร้างครั้งละหนึ่งภาพ แนบภาพอ้างอิงได้หนึ่งภาพในโหมดแชท")
            req.model, req.mali = PAINTER, True
            # A chat turn may end with text. Existing image-only callers still get an image.
            req.mali_turn = turn
            if options:
                req.mali_mode = mode
                review = request.headers.get("x-mali-review", "0")
                if req.mali_mode not in ("auto", "chat", "prompt", "expand", "direct", "focus", "inpaint") or review not in ("0", "1"):
                    raise BridgeError(400, "invalid_mode", "เลือกโหมดมะลิและการตรวจภาพอีกครั้ง")
                req.review = review == "1" and req.mali_mode not in ("chat", "prompt", "focus")
        result = await image_jobs.submit(req, owner, request.headers.get("idempotency-key", ""))
        return JSONResponse(result, status_code=202, headers={"Cache-Control": "no-store", "Location": "/v1/images/jobs/" + result["id"], "Retry-After": "2"})

    @app.post("/v1/moderation")
    async def moderate_media(request: Request):
        """ตรวจสื่อที่ส่งมาโดยไม่บันทึกไฟล์หรือ log เนื้อหา"""
        authed(request)
        raw = await read_capped(request, MODERATION_BODY_LIMIT)
        try:
            body = json.loads(raw or b"null")
        except ValueError:
            raise BridgeError(400, "invalid_json", "เนื้อหาต้องเป็น JSON")
        media_type = str(body.get("media_type") or "image/png") if isinstance(body, dict) else ""
        is_video = media_type.startswith("video/")
        encoded = body.get("video" if is_video else "image") if isinstance(body, dict) else None
        max_bytes = MAX_MODERATION_VIDEO_BYTES if is_video else MAX_MODERATION_IMAGE_BYTES
        media_label = "วิดีโอ" if is_video else "ภาพ"
        if not isinstance(encoded, str) or not encoded or len(encoded) > (max_bytes * 4 // 3) + 16:
            raise BridgeError(413, "moderation_media_too_large", f"{media_label}สำหรับตรวจความปลอดภัยว่างหรือใหญ่เกินกำหนด")
        try:
            media_bytes = base64.b64decode(encoded, validate=True)
            if not media_bytes or len(media_bytes) > max_bytes:
                raise ValueError("media size")
            if not is_video:
                with Image.open(io.BytesIO(media_bytes)) as image:
                    if image.width * image.height > 50_000_000:
                        raise ValueError("image dimensions")
                    image.verify()
            elif not (media_bytes[4:8] == b"ftyp" or media_bytes.startswith(b"\x1aE\xdf\xa3")):
                raise ValueError("video signature")
        except Exception:
            raise BridgeError(400, "invalid_moderation_media", f"ไฟล์{media_label}สำหรับตรวจความปลอดภัยไม่ถูกต้อง")
        detector = app.state.nsfw_classifier
        if detector is None:
            try:
                from opennsfw_onnx import NSFWClassifier
                detector = NSFWClassifier(intra_op_num_threads=2)
                app.state.nsfw_classifier = detector
            except Exception:
                raise BridgeError(503, "moderation_unavailable", "ตัวตรวจภาพยังไม่พร้อมใช้งาน")
        try:
            threshold = float(os.environ.get("PUBLIC_NSFW_THRESHOLD", "0.30"))
        except ValueError:
            threshold = 0.30
        threshold = max(0.05, min(0.95, threshold))
        if is_video:
            score, sampled, duration = await run_in_threadpool(_score_video, media_bytes, detector, threshold)
        else:
            try:
                result = await run_in_threadpool(detector.classify, media_bytes)
                score = float(getattr(result, "nsfw", result))
            except Exception:
                raise BridgeError(503, "moderation_unavailable", "ตรวจภาพไม่สำเร็จ")
            if not math.isfinite(score) or score < 0 or score > 1:
                raise BridgeError(503, "moderation_unavailable", "ผลตรวจภาพไม่ถูกต้อง")
            sampled, duration = 1, 0
        is_nsfw = score >= threshold
        return JSONResponse(
            {"safe": not is_nsfw, "is_nsfw": is_nsfw, "nsfw_probability": round(score, 5), "threshold": threshold,
             "frames_sampled": sampled, "duration_seconds": round(duration, 3) if is_video else None},
            headers={"Cache-Control": "no-store"}
        )

    def respond(images: list[bytes]) -> dict[str, Any]:
        return {"created": int(time.time()), "data": [{"b64_json": base64.b64encode(b).decode()} for b in images]}

    @app.post("/v1/images/generations")
    async def generations(request: Request):
        authed(request)   # ตรวจ Key ก่อนอ่านเนื้อหาคำขอ
        raw = await read_capped(request, JSON_BODY_LIMIT)
        try:
            body = json.loads(raw or b"null")
        except ValueError:
            raise BridgeError(400, "invalid_json", "เนื้อหาต้องเป็น JSON")
        if not isinstance(body, dict):
            raise BridgeError(400, "invalid_json", "เนื้อหาต้องเป็น JSON object")
        req = parse_request(body, s)
        return respond(await svc.generate(req))

    @app.post("/v1/videos")
    async def submit_video(request: Request):
        authed(request)
        if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
            raise BridgeError(415, "unsupported_media_type", "งานวิดีโอต้องส่งเป็น multipart/form-data")
        cap = s.max_upload_bytes + 1024 * 1024
        data = await read_capped(request, cap)

        async def replay():
            return {"type": "http.request", "body": data, "more_body": False}

        form = await StarletteRequest(request.scope, replay).form(max_files=1, max_fields=20)
        try:
            fields: dict[str, str] = {}
            unexpected_upload = False
            for key in form.keys():
                value = form.get(key)
                if isinstance(value, str):
                    fields[key] = value
                elif key != "input_reference" and hasattr(value, "read"):
                    unexpected_upload = True
            if unexpected_upload:
                raise BridgeError(400, "invalid_parameter", "รองรับไฟล์อ้างอิงเฉพาะช่อง input_reference")
            reference = form.get("input_reference")
            reference_bytes = None
            if reference is not None and hasattr(reference, "read"):
                reference_bytes = await reference.read(s.max_upload_bytes + 1)
                if len(reference_bytes) > s.max_upload_bytes:
                    raise BridgeError(413, "file_too_large", "ภาพอ้างอิงใหญ่เกินกำหนด")
                if not reference_bytes:
                    raise BridgeError(400, "invalid_image", "ภาพอ้างอิงว่างเปล่า")
            result = await video_svc.submit(fields, reference_bytes, owner=principal(request.headers.get("x-bridge-owner")))
        finally:
            await form.close()
        return JSONResponse(result, status_code=202, headers={"Cache-Control": "no-store"})

    @app.get("/v1/videos/{job_id}")
    async def video_status(job_id: str, request: Request):
        authed(request)
        result = video_svc.status(job_id, owner=principal(request.headers.get("x-bridge-owner")))
        if result is None:
            raise BridgeError(404, "video_job_not_found", "ไม่พบงานวิดีโอนี้หรือหมดอายุแล้ว")
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    @app.get("/v1/videos/{job_id}/content")
    async def video_content(job_id: str, request: Request):
        authed(request)
        result = video_svc.result(job_id, owner=principal(request.headers.get("x-bridge-owner")))
        if result is None:
            status = video_svc.status(job_id, owner=principal(request.headers.get("x-bridge-owner")))
            if status is None:
                raise BridgeError(404, "video_job_not_found", "ไม่พบงานวิดีโอนี้หรือหมดอายุแล้ว")
            raise BridgeError(409, "video_not_ready", "วิดีโอยังไม่พร้อมดาวน์โหลด")
        return FileResponse(
            result["path"], media_type=result["mime"], filename=f"{job_id}.{result['mime'].split('/')[-1]}",
            headers={"Cache-Control": "no-store"},
        )

    @app.delete("/v1/videos/{job_id}")
    @app.post("/v1/videos/{job_id}/cancel")
    async def video_cancel(job_id: str, request: Request):
        authed(request)
        result = await video_svc.cancel(job_id, owner=principal(request.headers.get("x-bridge-owner")))
        if result is None:
            raise BridgeError(404, "video_job_not_found", "ไม่พบงานวิดีโอนี้หรือหมดอายุแล้ว")
        return JSONResponse(result, status_code=202 if result["status"] not in {"cancelled", "completed", "failed"} else 200,
                            headers={"Cache-Control": "no-store"})

    async def parse_edit(request: Request):
        authed(request)
        ctype = request.headers.get("content-type", "")
        if not ctype.lower().startswith("multipart/form-data"):
            raise BridgeError(415, "unsupported_media_type", "ต้องส่งเป็น multipart/form-data")
        cap = s.max_upload_bytes * (s.max_images + 1) + 1024 * 1024
        data = await read_capped(request, cap)

        async def replay():
            return {"type": "http.request", "body": data, "more_body": False}

        form = await StarletteRequest(request.scope, replay).form(max_files=s.max_images + 2, max_fields=40)
        try:
            fields: dict[str, Any] = {}
            for k in form.keys():
                v = form.get(k)
                if isinstance(v, str):
                    fields[k] = v

            async def read_file(f, what: str) -> bytes:
                b = await f.read()
                if len(b) > s.max_upload_bytes:
                    raise BridgeError(413, "file_too_large", f"ไฟล์ {what} ใหญ่เกิน {s.max_upload_bytes // (1024 * 1024)} MB")
                return b

            files = [f for k in ("image", "image[]") for f in form.getlist(k) if hasattr(f, "read")]
            if not files:
                raise BridgeError(400, "missing_image", "ต้องแนบไฟล์ image")
            if len(files) > s.max_images:
                raise BridgeError(400, "too_many_images", f"แนบภาพอ้างอิงได้ไม่เกิน {s.max_images} ภาพ")
            req = parse_request(fields, s)
            req.images = [await read_file(file, "image") for file in files]
            m = form.get("mask")
            if m is not None and hasattr(m, "read"):
                req.mask = await read_file(m, "mask")
        finally:
            await form.close()
        return req

    @app.post("/v1/images/edits")
    async def edits(request: Request):
        req = await parse_edit(request)
        return respond(await svc.generate(req))

    return app


def main() -> None:
    import uvicorn
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    s = Settings.from_env()
    app = create_app(s)
    uvicorn.run(app, host=s.host, port=s.port, log_level="info", timeout_keep_alive=30)


if __name__ == "__main__":
    main()
