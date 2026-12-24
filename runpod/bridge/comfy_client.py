"""ไคลเอนต์ ComfyUI (stdlib ล้วน) — ใช้ได้เฉพาะ 127.0.0.1
เรียกผ่าน asyncio.to_thread; ปิด proxy/redirect; จำกัดขนาดคำตอบ; ไม่ส่งรายละเอียดภายในของ ComfyUI กลับผู้ใช้ (บันทึกใน log เท่านั้น)"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass

from errors import BridgeError, execution_error
from settings import validate_comfy_url

log = logging.getLogger("bridge.comfy")
_PROMPT_ID_RE = re.compile(r"^[0-9A-Za-z-]{8,64}$")
_UPLOAD_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
MAX_JSON_BYTES = 8 * 1024 * 1024
MAX_IMAGE_BYTES = 64 * 1024 * 1024
MAX_VIDEO_BYTES = 300 * 1024 * 1024


@dataclass(frozen=True)
class ImageRef:
    filename: str
    subfolder: str
    type: str


@dataclass(frozen=True)
class VideoRef:
    filename: str
    subfolder: str
    type: str


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def _unavailable() -> BridgeError:
    return BridgeError(502, "comfyui_unavailable", "ติดต่อ ComfyUI (ตัวสร้างภาพ) ไม่ได้")


def _safe_node_error_summary(value) -> str:
    """Return only node/exception labels for diagnostics; exclude inputs and tracebacks."""
    try:
        from diagnostics import _redact
        entries = []
        node_errors = value.get("node_errors") if isinstance(value, dict) else None
        if isinstance(node_errors, dict):
            for node_id, details in list(node_errors.items())[:5]:
                if not isinstance(details, dict):
                    continue
                node_type = str(details.get("class_type") or details.get("node_type") or "node")
                errors = details.get("errors") if isinstance(details.get("errors"), list) else []
                for err in errors[:2]:
                    if not isinstance(err, dict):
                        continue
                    exception_type = str(err.get("exception_type") or details.get("exception_type") or "error")
                    message = str(err.get("exception_message") or details.get("exception_message") or "")
                    secrets = tuple(x for k, x in __import__("os").environ.items()
                                    if x and any(t in k.upper() for t in ("KEY", "SECRET", "TOKEN", "PASSWORD", "CREDENTIAL")))
                    safe_message = _redact(message, secrets)
                    safe_message = re.sub(r"(?i)(?:/workspace|/home|/root|/tmp)/[^\s,;\"']+", "[PATH]", safe_message)
                    # Do not emit a message if it resembles a serialized private payload.
                    if safe_message.startswith("[line omitted:"):
                        safe_message = "[รายละเอียดถูกตัดเพื่อความเป็นส่วนตัว]"
                    entries.append(f"node={node_type[:80]} exception={exception_type[:80]} message={safe_message[:180]}")
        # Some ComfyUI builds put structured errors directly under error/details.
        if not entries and isinstance(value, dict):
            error = value.get("error") if isinstance(value.get("error"), dict) else {}
            node_type = str(error.get("node_type") or "")
            exception_type = str(error.get("exception_type") or "")
            message = str(error.get("message") or "")
            if node_type or exception_type:
                safe_message = _redact(message, ())
                safe_message = re.sub(r"(?i)(?:/workspace|/home|/root|/tmp)/[^\s,;\"']+", "[PATH]", safe_message)
                if safe_message.startswith("[line omitted:"):
                    safe_message = "[รายละเอียดถูกตัดเพื่อความเป็นส่วนตัว]"
                entries.append(f"node={node_type[:80] or 'unknown'} exception={exception_type[:80] or 'unknown'} message={safe_message[:180]}")
        return "; ".join(entries)[:700]
    except Exception:
        return ""


class ComfyClient:
    def __init__(self, base_url: str = "http://127.0.0.1:8188", *, call_timeout: float = 30.0, poll_interval: float = 0.5):
        self.base = validate_comfy_url(base_url)
        self.call_timeout = call_timeout
        self.poll_interval = poll_interval
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        self._model_lock = asyncio.Lock()
        self._active_model_id: str | None = None
        self._loaded_model_id: str | None = None
        self._verified_empty = False
        self.targeted_cancel_supported: bool | None = None

    # ---------- ชั้นล่าง (blocking) ----------
    def _http(self, method: str, path: str, *, body: bytes | None = None, headers: dict | None = None,
              timeout: float | None = None, max_bytes: int = MAX_JSON_BYTES) -> bytes:
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=headers or {})
        try:
            with self._opener.open(req, timeout=timeout or self.call_timeout) as resp:
                data = resp.read(max_bytes + 1)
        except urllib.error.HTTPError as e:
            try:
                detail = e.read(2000).decode("utf-8", "replace")
            except Exception:
                detail = ""
            try:
                error_payload = json.loads(detail) if detail else {}
                diagnostic_detail = _safe_node_error_summary(error_payload)
            except (TypeError, ValueError):
                diagnostic_detail = ""
                error_payload = {}
            log.warning("ComfyUI %s %s -> HTTP %s (response body omitted)", method, path.split("?")[0], e.code)
            if e.code == 400:
                err = BridgeError(502, "comfyui_rejected", "ComfyUI ปฏิเสธ workflow (ตรวจชื่อโมเดล/ค่าพารามิเตอร์ และดู Diagnostics)")
                error_info = error_payload.get("error", {}) if isinstance(error_payload, dict) else {}
                if isinstance(error_info, dict):
                    description = str(error_info.get("message", "")) + " " + str(error_info.get("details", ""))
                    if "does not exist" in description.lower() and ("node" in description.lower() or "class_type" in description.lower()):
                        err = BridgeError(503, "missing_node", "ไม่พบ ComfyUI node ที่ workflow ต้องใช้; ตรวจรุ่นและ custom nodes")
                err.diagnostic_message = diagnostic_detail
                raise err
            err = BridgeError(502, "comfyui_error", f"ComfyUI ตอบ HTTP {e.code}")
            err.upstream_status = e.code
            raise err
        except OSError:  # URLError, ConnectionError, timeout
            raise _unavailable()
        if len(data) > max_bytes:
            raise BridgeError(502, "comfyui_bad_response", "ComfyUI ส่งข้อมูลใหญ่ผิดปกติ")
        return data

    def _json(self, method: str, path: str, payload=None, **kw):
        body = None if payload is None else json.dumps(payload).encode()
        headers = {"Content-Type": "application/json"} if body is not None else {}
        raw = self._http(method, path, body=body, headers=headers, **kw)
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except ValueError:
            raise BridgeError(502, "comfyui_bad_response", "ComfyUI ตอบรูปแบบที่ไม่ถูกต้อง")

    # ---------- ชั้นบน (async) ----------
    async def system_stats(self) -> dict:
        """อ่าน /system_stats สำหรับ Diagnostics; ไม่ส่งค่าใดกลับในข้อความผิดพลาด"""
        return await asyncio.to_thread(self._json, "GET", "/system_stats", timeout=5.0)

    async def object_info(self, node: str) -> dict:
        """อ่านข้อมูล Node เฉพาะชื่อที่ caller กำหนด (ไม่รับ path จากผู้ใช้)"""
        if not re.fullmatch(r"[A-Za-z0-9_]{1,80}", str(node or "")):
            raise ValueError("invalid node name")
        return await asyncio.to_thread(self._json, "GET", f"/object_info/{node}", timeout=5.0)

    async def qwen_workflow_schemas(self) -> dict[str, dict]:
        """ตรวจ node และ input schema จริงก่อนส่ง workflow Qwen."""
        names = ("TextEncodeQwenImageEditPlus", "EmptySD3LatentImage", "ConditioningZeroOut")
        results = await asyncio.gather(*(self.object_info(name) for name in names))
        return dict(zip(names, results))

    async def ping(self) -> bool:
        try:
            stats = await asyncio.to_thread(self._json, "GET", "/system_stats", timeout=2.0)
            return isinstance(stats, dict) and isinstance(stats.get("system"), dict)
        except BridgeError:
            return False

    async def activate_model(self, model_id: str) -> bool | None:
        """Free the previous model before switching image/video profiles on the single GPU."""
        async with self._model_lock:
            if self._active_model_id == model_id:
                return False if self._loaded_model_id == model_id else None
            if not self._verified_empty:
                await self._release(wait=True)
            self._verified_empty = False
            self._active_model_id = model_id
            self._loaded_model_id = None
            return True

    async def _release(self, *, wait):
        # /free only schedules an unload. Never retain a warm-cache claim
        # after a failed request, a stale queue reading or a cancelled wait.
        self._verified_empty = False
        self._loaded_model_id = None
        queue = await self.queue_state()
        if queue.get("queue_running") != [] or queue.get("queue_pending") != []:
            raise BridgeError(503, "gpu_busy", "ไม่คืน VRAM ขณะที่ยังมีงานในคิว ComfyUI")
        self._active_model_id = None
        await asyncio.to_thread(self._json, "POST", "/free",
                                {"unload_models": True, "free_memory": True}, timeout=30.0)
        if wait:
            await self._wait_for_unload()
            self._verified_empty = True

    async def _wait_for_unload(self):
        deadline = time.monotonic() + 60
        while True:
            devices = (await self.system_stats()).get("devices") or []
            if os.environ.get("RUNPOD_POD_ID") and not any(
                    d.get("type") == "cuda" and all(type(d.get(k)) in (int, float)
                    for k in ("torch_vram_total", "torch_vram_free")) for d in devices):
                raise BridgeError(503, "gpu_unknown", "ComfyUI ยังไม่รายงานหน่วยความจำ CUDA")
            if not any(d.get("type") == "cuda" and
                       d.get("torch_vram_total", 0) - d.get("torch_vram_free", 0) > 1024 ** 3
                       for d in devices):
                return
            if time.monotonic() >= deadline:
                raise BridgeError(503, "model_unload_timeout", "ComfyUI ยังไม่คืน VRAM จึงไม่โหลดโมเดลซ้อน")
            await asyncio.sleep(0.25)

    def note_model_completed(self, model_id: str) -> None:
        # A recovered/retried prompt is stronger evidence than a startup cache guess.
        self._verified_empty = False
        self._active_model_id = model_id
        self._loaded_model_id = model_id

    def mark_model_unknown(self) -> None:
        self._verified_empty = False
        self._loaded_model_id = None

    async def checkpoints(self) -> list[str]:
        """รายชื่อไฟล์ checkpoint ที่ ComfyUI เห็นจริง (รองรับทั้งรูปแบบ [[...]] เดิมและ ["COMBO",{options}] ใหม่)"""
        j = await asyncio.to_thread(self._json, "GET", "/object_info/CheckpointLoaderSimple")
        try:
            spec = j["CheckpointLoaderSimple"]["input"]["required"]["ckpt_name"]
            first = spec[0]
            names = first if isinstance(first, list) else (spec[1].get("options") if first == "COMBO" else None)
        except (KeyError, IndexError, TypeError, AttributeError):
            names = None
        if not isinstance(names, list):
            raise BridgeError(502, "comfyui_bad_response", "อ่านรายชื่อ checkpoint จาก ComfyUI ไม่ได้")
        return [n for n in names if isinstance(n, str)]

    async def upload_image(self, name: str, data: bytes) -> str:
        """อัปโหลดเข้า input/ ของ ComfyUI (ชื่อคงที่ + overwrite เพื่อไม่ให้ไฟล์สะสม) คืนชื่อที่ใช้กับ LoadImage"""
        if not _UPLOAD_NAME_RE.match(name):
            raise ValueError("bad upload name")
        boundary = "----bridge" + uuid.uuid4().hex
        parts = []
        for k, v in (("type", "input"), ("overwrite", "true")):
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="{name}"\r\n'
                     f'Content-Type: image/png\r\n\r\n'.encode() + data + b"\r\n")
        parts.append(f"--{boundary}--\r\n".encode())
        j = await asyncio.to_thread(self._json_raw_post, "/upload/image", b"".join(parts),
                                    f"multipart/form-data; boundary={boundary}")
        got = j.get("name") if isinstance(j, dict) else None
        if not isinstance(got, str) or not got:
            raise BridgeError(502, "comfyui_bad_response", "ComfyUI ไม่ยืนยันการอัปโหลดภาพ")
        sub = j.get("subfolder") or ""
        return f"{sub}/{got}" if sub else got

    def _json_raw_post(self, path: str, body: bytes, content_type: str):
        raw = self._http("POST", path, body=body, headers={"Content-Type": content_type}, timeout=60.0)
        try:
            return json.loads(raw or b"{}")
        except ValueError:
            raise BridgeError(502, "comfyui_bad_response", "ComfyUI ตอบรูปแบบที่ไม่ถูกต้อง")

    async def queue_prompt(self, workflow: dict, client_id: str) -> str:
        j = await asyncio.to_thread(self._json, "POST", "/prompt", {"prompt": workflow, "client_id": client_id})
        pid = j.get("prompt_id") if isinstance(j, dict) else None
        if not isinstance(pid, str) or not _PROMPT_ID_RE.match(pid):
            raise BridgeError(502, "comfyui_bad_response", "ComfyUI ไม่ส่ง prompt_id กลับมา")
        return pid

    async def history(self, prompt_id: str) -> dict | None:
        if not _PROMPT_ID_RE.fullmatch(prompt_id or ""):
            raise ValueError("invalid prompt id")
        data = await asyncio.to_thread(self._json, "GET", f"/history/{prompt_id}")
        entry = data.get(prompt_id) if isinstance(data, dict) else None
        return entry if isinstance(entry, dict) else None

    async def queue_state(self) -> dict:
        value = await asyncio.to_thread(self._json, "GET", "/queue", timeout=5.0)
        if not isinstance(value, dict):
            raise _unavailable()
        return value

    async def find_client_prompt(self, client_id: str) -> str | None:
        """Reconcile a lost /prompt response; never resubmit an ambiguous execution."""
        queue = await self.queue_state()
        def match(candidates):
            for item in candidates:
                if (isinstance(item, (list, tuple)) and len(item) > 3 and isinstance(item[3], dict)
                        and item[3].get("client_id") == client_id and _PROMPT_ID_RE.fullmatch(str(item[1]))):
                    return item[1]
            return None
        found = match([*(queue.get("queue_running") or []), *(queue.get("queue_pending") or [])])
        if found:
            return found
        history = await asyncio.to_thread(self._json, "GET", "/history?max_items=20")
        return match(v.get("prompt") for v in history.values() if isinstance(v, dict)) if isinstance(history, dict) else None

    async def watch_events(self, client_id: str, callback, ready: asyncio.Event) -> None:
        """Optional local WebSocket observation. Loss of telemetry never cancels a job."""
        try:
            from websockets.legacy.client import connect
        except ImportError:
            ready.set()
            return
        url = self.base.replace("http://", "ws://", 1) + "/ws?clientId=" + urllib.parse.quote(client_id, safe="")
        try:
            while True:
                try:
                    async with connect(url, open_timeout=3, close_timeout=1, max_size=2 * 1024 * 1024,
                                       ping_interval=20, ping_timeout=20) as socket:
                        ready.set()
                        async for raw in socket:
                            if not isinstance(raw, str):
                                continue  # binary previews are not retained in Bridge RAM
                            try:
                                value = json.loads(raw)
                            except (TypeError, ValueError):
                                continue
                            if isinstance(value, dict):
                                callback(value)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    ready.set()
                    await asyncio.sleep(5)
        finally:
            ready.set()

    @staticmethod
    def result_from_history(entry: dict) -> list[ImageRef] | None:
        status = entry.get("status") or {}
        if status.get("status_str") == "error":
            err = BridgeError(502, "generation_failed", "ComfyUI สร้างภาพไม่สำเร็จ (ดู Diagnostics)")
            for item in status.get("messages", []) if isinstance(status.get("messages"), list) else []:
                if isinstance(item, (list, tuple)) and len(item) > 1 and item[0] == "execution_error":
                    detail = item[1] if isinstance(item[1], dict) else {}
                    err = execution_error(detail)
                    err.diagnostic_message = _safe_node_error_summary({"node_errors": {str(detail.get("node_id", "node")): {
                        "node_type": detail.get("node_type"), "errors": [{
                            "exception_type": detail.get("exception_type"), "exception_message": detail.get("exception_message")}]}}})
                elif isinstance(item, (list, tuple)) and item and item[0] == "execution_interrupted":
                    err = BridgeError(409, "execution_interrupted", "ComfyUI ยกเลิกการประมวลผลแล้ว")
            raise err
        refs = _collect_images(entry.get("outputs"))
        if refs:
            return refs
        if status.get("completed"):
            raise BridgeError(502, "no_image_produced", "ComfyUI ทำงานจบแต่ไม่มีภาพผลลัพธ์")
        return None

    async def wait_for_result(self, prompt_id: str, timeout: float, *, context=None, on_residency=None) -> list[ImageRef]:
        deadline = time.monotonic() + max(0.0, timeout)
        network_failed_at = None
        missing_since = None
        while True:
            if context is not None:
                await context.check_watchdog()
            try:
                entry = await self.history(prompt_id)
                network_failed_at = None
                if context is not None and context.record.get("reconnecting"):
                    context.update(reconnecting=False)
                if entry is not None:
                    refs = self.result_from_history(entry)
                    if refs:
                        if on_residency or (context is not None and "91" in context.workflow):
                            from paint_policy import residency_from_history
                            report = residency_from_history(entry.get("outputs"))
                            if report and context is not None:
                                context.metric(**report)
                                context.manager.service.gpu.metrics.update(report)
                            elif report and on_residency:
                                on_residency(report)
                        return refs
                if context is not None and entry is None:
                    queue = await self.queue_state()
                    present = any(isinstance(it, (tuple, list)) and len(it) > 1 and it[1] == prompt_id
                                  for it in [*(queue.get("queue_running") or []), *(queue.get("queue_pending") or [])])
                    if present:
                        missing_since = None
                    else:
                        missing_since = missing_since or time.monotonic()
                        if time.monotonic() - missing_since > 5:
                            raise BridgeError(502, "executor_restarted", "ไม่พบงานเดิมใน ComfyUI; ไม่สามารถทำ sampling ต่อจากขั้นเดิมได้")
            except BridgeError as exc:
                if context is None or exc.code not in ("comfyui_unavailable", "comfyui_error"):
                    raise
                network_failed_at = network_failed_at or time.monotonic()
                context.update(reconnecting=True)
                if time.monotonic() - network_failed_at > context.s.job_network_grace:
                    raise BridgeError(502, "network_failure", "การเชื่อมต่อ ComfyUI ขาดนานเกินนโยบาย; ตรวจ GPU worker")
            if time.monotonic() >= deadline:
                raise BridgeError(504, "processing_timeout" if context else "timeout", "รอ ComfyUI สร้างภาพนานเกินนโยบายเวลาสูงสุด")
            await asyncio.sleep(self.poll_interval)

    async def fetch_image(self, ref: ImageRef, *, timeout: float = 60.0) -> bytes:
        q = urllib.parse.urlencode({"filename": ref.filename, "subfolder": ref.subfolder, "type": ref.type})
        return await asyncio.to_thread(self._http, "GET", f"/view?{q}", timeout=timeout, max_bytes=MAX_IMAGE_BYTES)

    async def wait_for_video_result(self, prompt_id: str, timeout: float, on_poll=None) -> list[VideoRef]:
        started = time.monotonic()
        deadline = started + max(0.0, timeout)
        while True:
            if on_poll is not None:
                try:
                    on_poll(time.monotonic() - started)
                except Exception:  # noqa: BLE001 — ตัวแสดงความคืบหน้าห้ามทำให้งานล้ม
                    pass
            hist = await asyncio.to_thread(self._json, "GET", f"/history/{prompt_id}")
            entry = hist.get(prompt_id) if isinstance(hist, dict) else None
            if isinstance(entry, dict):
                status = entry.get("status") or {}
                if status.get("status_str") == "error":
                    log.warning("ComfyUI video job %s failed (node details omitted)", prompt_id)
                    raise BridgeError(502, "generation_failed", "ComfyUI สร้างวิดีโอไม่สำเร็จ (ดู Diagnostics)")
                refs = _collect_videos(entry.get("outputs"))
                if refs:
                    return refs
                if status.get("completed"):
                    raise BridgeError(502, "no_video_produced", "ComfyUI ทำงานจบแต่ไม่มีไฟล์วิดีโอ")
            if time.monotonic() >= deadline:
                raise BridgeError(504, "timeout", "รอ ComfyUI สร้างวิดีโอนานเกินกำหนด")
            await asyncio.sleep(self.poll_interval)

    async def fetch_video(self, ref: VideoRef) -> bytes:
        q = urllib.parse.urlencode({"filename": ref.filename, "subfolder": ref.subfolder, "type": ref.type})
        return await asyncio.to_thread(self._http, "GET", f"/view?{q}", timeout=180.0, max_bytes=MAX_VIDEO_BYTES)

    async def free_memory(self, *, wait=False) -> None:
        async with self._model_lock:
            await self._release(wait=wait)

    async def cancel(self, prompt_id: str) -> bool:
        """Only use atomic targeted cancellation; never call legacy global /interrupt.

        Older ComfyUI can safely remove a queued prompt, but cannot guarantee that
        a global interrupt won't race another client's prompt. Keep the GPU slot
        quarantined when running cancellation cannot be confirmed.
        """
        if not _PROMPT_ID_RE.fullmatch(prompt_id or ""):
            return False
        try:
            q = await self.queue_state()
            running = [it[1] for it in (q.get("queue_running") or []) if isinstance(it, list) and len(it) > 1]
            if prompt_id in running:
                try:
                    await asyncio.to_thread(self._json, "POST", f"/api/jobs/{prompt_id}/cancel", {}, timeout=5.0)
                    self.targeted_cancel_supported = True
                except BridgeError as exc:
                    if getattr(exc, "upstream_status", None) == 404:
                        self.targeted_cancel_supported = False
                    return False
            else:
                await asyncio.to_thread(self._json, "POST", "/queue", {"delete": [prompt_id]}, timeout=5.0)
            return True
        except Exception:
            log.warning("targeted cancellation unconfirmed (prompt_id=%s)", prompt_id)
            return False

    async def cancel_and_wait(self, prompt_id: str, timeout: float = 15.0) -> bool:
        await self.cancel(prompt_id)
        deadline = time.monotonic() + max(0, timeout)
        while True:
            try:
                queue = await self.queue_state()
                ids = [it[1] for it in [*(queue.get("queue_running") or []), *(queue.get("queue_pending") or [])]
                       if isinstance(it, (list, tuple)) and len(it) > 1]
                if prompt_id not in ids:
                    return True
            except BridgeError:
                pass
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(min(self.poll_interval, 1.0))


def _collect_images(outputs) -> list[ImageRef]:
    refs: list[ImageRef] = []
    if not isinstance(outputs, dict):
        return refs
    for node in outputs.values():
        for im in (node.get("images") if isinstance(node, dict) else None) or []:
            if isinstance(im, dict) and isinstance(im.get("filename"), str) and im.get("type") in ("temp", "output"):
                refs.append(ImageRef(im["filename"], str(im.get("subfolder") or ""), im["type"]))
    return refs


_VIDEO_EXTS = (".mp4", ".webm", ".mkv", ".mov")


def _collect_videos(outputs) -> list[VideoRef]:
    """รวมไฟล์วิดีโอจาก outputs ของ ComfyUI

    SaveVideo/PreviewVideo ของ ComfyUI รุ่นใหม่ส่งไฟล์กลับใน key "images" พร้อม "animated": [true]
    (ไม่ใช่ "videos") จึงรองรับทั้ง videos / images / gifs โดยรับเฉพาะไฟล์ที่นามสกุลเป็นวิดีโอ
    """
    refs: list[VideoRef] = []
    if not isinstance(outputs, dict):
        return refs
    for node in outputs.values():
        if not isinstance(node, dict):
            continue
        for key in ("videos", "images", "gifs"):
            for video in node.get(key) or []:
                if not (isinstance(video, dict) and isinstance(video.get("filename"), str)
                        and video.get("type") in ("temp", "output")):
                    continue
                if not video["filename"].lower().endswith(_VIDEO_EXTS):
                    continue
                ref = VideoRef(video["filename"], str(video.get("subfolder") or ""), video["type"])
                if ref not in refs:
                    refs.append(ref)
    return refs
