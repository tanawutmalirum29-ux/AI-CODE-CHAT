"""Asynchronous, durable image jobs scoped to authenticated Bridge principals.

No HTTP request owns the GPU task. Restart reconnects to an existing executor
prompt or explicitly fails it; it never claims to restore sampler state.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import math
import os
import time
from dataclasses import replace, asdict

from benchmark_stats import summarize_jobs
from paint_profiler import Profiler
from errors import BridgeError
from job_store import JobStore, TERMINAL, fingerprint
from params import SEED_MAX
from gpu_control import managed_job
from resource_manager import ResourceManager

log = logging.getLogger("bridge.jobs")
STAGES = frozenset({"queued", "planning", "expanding", "releasing", "reviewing", "loading_model", "encoding", "processing", "decoding", "saving", *TERMINAL})


class JobExecution:
    def __init__(self, manager, record):
        self.manager = manager
        self.s = manager.s
        self.id = record["id"]
        self.record = record
        self.started = time.monotonic()
        self.last_progress = self.started
        self.stage_started = self.started
        self.last_sample = 0.0
        self.workflow = {}
        self.current_node = None
        self.loader_started = None
        self.model_seconds = 0.0
        self.profiler = Profiler()
        self.resources = ResourceManager(storage_path=os.environ.get("STORAGE_PATH") or self.s.job_dir,
                                         mode=os.environ.get("BRIDGE_MEMORY_MODE", "auto"))

    @property
    def shutting_down(self):
        return self.manager.shutting_down

    @property
    def deadline(self):
        used = max(0.0, time.time() - (self.record.get("started_at") or time.time()))
        return time.monotonic() + max(0.0, self.s.job_max_seconds - used)

    def update(self, **values):
        self.record = self.manager.store.update(self.id, **values)

    def metric(self, **values):
        self.update(metrics={**self.record["metrics"], **values})

    def stage(self, stage, *, progress=None):
        if stage not in STAGES:
            return
        if self.record["stage"] != stage:
            self.stage_started = time.monotonic()
            self.last_progress = self.stage_started
        if stage in {"loading_model", "processing", "encoding", "decoding", "saving"} and self.record.get("model"):
            self.manager.service.gpu.state(self.record["model"], "LOADING" if stage == "loading_model" else "PROCESSING")
        self.update(stage=stage, status=stage, progress=progress, reconnecting=False)

    def on_event(self, event):
        data = event.get("data")
        if not isinstance(data, dict):
            return
        pid = data.get("prompt_id")
        if pid and self.record.get("prompt_id") and pid != self.record["prompt_id"]:
            return
        kind = event.get("type")
        if kind == "execution_success" or (kind == "executing" and data.get("node") is None):
            self.profiler.enter()
            self.current_node = self.loader_started = None
            self.last_progress = time.monotonic()
        elif kind == "executing" and data.get("node") is not None:
            node_id = str(data["node"])
            node_type = str((self.workflow.get(node_id) or {}).get("class_type", ""))
            # Only observed execution events are evidence of stage progress.
            if self.current_node != node_id:
                self.profiler.enter(node_type)
                self.last_progress = time.monotonic()
                if self.loader_started is not None:
                    self.model_seconds += time.monotonic() - self.loader_started
                    self.manager.service.gpu.metrics["mediaLoadSeconds"] = round(self.model_seconds, 3)
                    self.metric(model_load_seconds=round(self.model_seconds, 3), model_load_measurement="loader-node wall time; lazy loading may occur later")
                    self.loader_started = None
                self.current_node = node_id
            if "Loader" in node_type:
                self.loader_started = time.monotonic()
                self.stage("loading_model")
            elif "Decode" in node_type:
                self.stage("decoding")
            elif "Encode" in node_type or node_type in ("LoadImage", "ConditioningZeroOut"):
                self.stage("encoding")
            elif "Sampler" in node_type:
                self.stage("processing")
            elif node_type in ("SaveImage", "PreviewImage"):
                self.stage("saving")
        elif kind == "progress":
            try:
                value, maximum = float(data["value"]), float(data["max"])
            except (KeyError, TypeError, ValueError):
                return
            if math.isfinite(value) and math.isfinite(maximum) and 0 <= value <= maximum and maximum > 0:
                self.last_progress = time.monotonic()
                self.profiler.step(value)
                self.update(progress=round(value * 100 / maximum, 2), progress_scope="current_node",
                            step=value, total_steps=maximum, reconnecting=False)
        elif kind in ("execution_start", "execution_cached", "execution_success", "executed"):
            self.last_progress = time.monotonic()

    async def check_watchdog(self):
        now = time.monotonic()
        if self.record.get("cancel_requested") or self.manager.store.get(self.id).get("cancel_requested"):
            raise asyncio.CancelledError()
        if now >= self.deadline:
            raise BridgeError(504, "processing_timeout", "งานใช้เวลาเกิน IMAGE_JOB_MAX_SECONDS ที่กำหนด")
        if now - self.last_sample >= 2:
            self.last_sample = now
            observed = await asyncio.to_thread(self.resources.observe)
            self.profiler.sample(observed["resources"])
            self.metric(peak_vram_bytes=observed.get("peakVramBytes"), peak_ram_bytes=observed.get("peakRamBytes"),
                        peak_measurement="sampled whole GPU/system including other processes")
            gpu = observed.get("resources", {}).get("gpu", {})
            # GPU activity is a liveness signal, never a fabricated completion %.
            if isinstance(gpu.get("utilizationPercent"), (int, float)) and gpu["utilizationPercent"] > 0:
                self.last_progress = now
        if self.record["stage"] == "loading_model":
            if now - self.stage_started > self.s.job_load_timeout:
                raise BridgeError(504, "model_loading_timeout", "โหลดโมเดลเกินเวลาที่กำหนด")
        elif now - self.started - self.model_seconds > self.s.job_processing_timeout:
            raise BridgeError(504, "processing_timeout", "ประมวลผลเกินเวลาที่กำหนด")
        # Loader has a distinct, longer bound because CPU/mmap I/O can be silent.
        silence_limit = self.s.job_load_timeout if self.record["stage"] == "loading_model" else self.s.job_no_progress_timeout
        if now - self.last_progress > silence_limit:
            raise BridgeError(504, "no_progress_timeout", "ไม่พบ execution event หรือสัญญาณ GPU ทำงานตามเวลาที่กำหนด")

    def before_submit(self, client_id, workflow, index):
        self.workflow = workflow
        self.update(submission_client_id=client_id, submission_started=True, image_index=index, workflow=workflow)

    def prompt_submitted(self, prompt_id):
        self.update(prompt_id=prompt_id)

    def save_outputs(self, index, images, seconds):
        self.stage("saving")
        names = [self.manager.store.save_output(self.id, index + offset, data) for offset, data in enumerate(images)]
        outputs = self.record["outputs"][:index] + names
        # A single journal update commits the entire decoder batch. On restart
        # an unfinished group is re-downloaded from the original ComfyUI id.
        elapsed = round(seconds / len(images), 3) if seconds is not None else None
        metrics = {**self.record["metrics"], "completed_images": len(outputs),
                   "per_image_seconds": [*self.record["metrics"].get("per_image_seconds", []), *([elapsed] * len(images))]}
        if len(images) > 1:
            metrics.update(decode_batch=2, per_image_seconds_measurement="amortized wall time for paired decode")
        self.update(outputs=outputs, image_index=len(outputs), prompt_id=None, metrics=metrics,
                    submission_started=False, submission_client_id=None, workflow=None, attempt=0)


class ImageJobs:
    def __init__(self, settings, service):
        self.s = settings
        self.service = service
        self.store = JobStore(settings)
        self.worker = None
        self.active_task = None
        self.active_id = None
        self.wake = asyncio.Event()
        self.submit_lock = asyncio.Lock()
        self.shutting_down = False
        self.process_lock = None
        self.latest_error = None
        self.recovery_slot = None

    def _lock_process(self):
        """Refuse multiple bridge processes sharing one GPU journal."""
        if self.process_lock is not None:
            return
        path = self.store.root / "worker.lock"
        file = path.open("a+b")
        try:
            if os.name == "nt":
                import msvcrt
                if file.tell() == 0:
                    file.write(b"0"); file.flush()
                file.seek(0)
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (OSError, ImportError):
            file.close()
            raise RuntimeError("Only one Bridge process may own IMAGE_JOB_DIR; use uvicorn workers=1")
        self.process_lock = file

    async def start(self):
        if self.worker is not None:
            return
        self._lock_process()
        self.store.cleanup()
        self.shutting_down = False
        # Reserve the GPU before the app accepts requests if an executor prompt
        # survived a Bridge restart. Sync/video requests cannot race reattachment.
        if any(row.get("submission_started") or row.get("cleanup_pending") for row in self.store.records() if row["status"] not in TERMINAL):
            self.recovery_slot = self.service._slots.get_nowait()
        self.worker = asyncio.create_task(self._work(), name="bridge-image-jobs")
        self.wake.set()

    async def close(self, *, release_lock=True):
        self.shutting_down = True
        if self.worker:
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
            self.worker = None
        if self.active_task:
            self.active_task.cancel()
            await asyncio.gather(self.active_task, return_exceptions=True)
        self.store.close()
        if release_lock:
            self.release_lock()

    def release_lock(self):
        if self.process_lock:
            self.process_lock.close()
            self.process_lock = None

    async def submit(self, req, owner: str, key: str) -> dict:
        async with self.submit_lock:
            digest = fingerprint(req)
            existing = self.store.by_key(owner, key)
            if existing:
                if existing["fingerprint"] != digest:
                    raise BridgeError(409, "idempotency_conflict", "Idempotency-Key นี้ถูกใช้กับคำขอที่มีข้อมูลต่างกันแล้ว")
                return self.public(existing)
            # Local validation is done before persistence; network/model checks run
            # in the worker, keeping this response independent of model load time.
            spec, *_ = self.service.validate_request(req)
            outstanding = sum(row["status"] not in TERMINAL for row in self.store.records())
            video = getattr(self.service, "video_service", None)
            if video:
                outstanding += sum(row["status"] not in TERMINAL for row in video.jobs.values())
            if outstanding >= self.s.queue_max + 1:
                raise BridgeError(429, "queue_full", "คิวสร้างภาพเต็ม ลองใหม่ภายหลัง", {"Retry-After": "15"})
            # Persist generated seed once, but fingerprint the original missing seed.
            import secrets
            normalized = replace(req, seed=req.seed if req.seed is not None else secrets.randbelow(SEED_MAX + 1),
                                 model=spec.id, steps=req.steps or spec.steps, cfg_scale=req.cfg_scale or spec.cfg_scale)
            record = self.store.create(owner, key, normalized, digest, model_snapshot=asdict(spec))
            self.wake.set()
            return self.public(record)

    def public(self, record):
        now = time.time()
        result = {key: record.get(key) for key in (
            "id", "status", "stage", "progress", "created_at", "updated_at", "started_at", "completed_at",
            "model", "error", "metrics", "quality", "cancel_requested", "reconnecting", "progress_scope", "step", "total_steps")}
        if record["status"] == "completed" and record.get("reply"):
            result["reply"] = record["reply"]
        elif record["status"] == "completed" and record.get("expanded"):
            result.update(expanded=record["expanded"], report=record.get("report"),
                          reviewWarning=record.get("reviewWarning"))
        result.update(object="image.job", elapsed_seconds=round(max(0, (record.get("completed_at") or now) - record["created_at"]), 3),
                      result_available=record["status"] == "completed" and bool(record.get("outputs")),
                      image_count=len(record.get("outputs") or []))
        return result

    def get(self, job_id, owner):
        record = self.store.get(job_id, owner)
        if not record:
            raise BridgeError(404, "image_job_not_found", "ไม่พบงานภาพนี้หรือหมดอายุแล้ว")
        return self.public(record)

    def by_key(self, key, owner):
        record = self.store.by_key(owner, key)
        if not record:
            raise BridgeError(404, "image_job_not_found", "ไม่พบงานภาพสำหรับ Idempotency-Key นี้")
        return self.public(record)

    async def cancel(self, job_id, owner):
        record = self.store.get(job_id, owner)
        if not record:
            raise BridgeError(404, "image_job_not_found", "ไม่พบงานภาพนี้หรือหมดอายุแล้ว")
        if record["status"] in TERMINAL:
            return self.public(record)
        record = self.store.update(job_id, cancel_requested=True)
        if job_id == self.active_id and self.active_task:
            self.active_task.cancel()
        elif not record.get("submission_started") and not record.get("prompt_id"):
            record = self.store.update(job_id, status="cancelled", stage="cancelled", completed_at=time.time(), progress=None,
                                       metrics={**record["metrics"], "generation_seconds": 0.0,
                                                "queue_seconds": max(0, time.time() - record["created_at"]),
                                                "total_seconds": max(0, time.time() - record["created_at"])})
            self.store.remove_inputs(job_id)
        self.wake.set()
        return self.public(record)

    def result_path(self, job_id, owner, index=0):
        record = self.store.get(job_id, owner)
        if not record:
            raise BridgeError(404, "image_job_not_found", "ไม่พบงานภาพนี้หรือหมดอายุแล้ว")
        if record["status"] != "completed":
            raise BridgeError(409, "image_job_not_ready", "งานภาพยังไม่เสร็จสมบูรณ์")
        path = self.store.result_path(record, index)
        if path is None:
            raise BridgeError(404, "image_result_missing", "ไม่พบภาพผลลัพธ์ที่บันทึกไว้")
        return path

    def result(self, job_id, owner):
        record = self.store.get(job_id, owner)
        self.result_path(job_id, owner, 0)
        return {"created": int(record["completed_at"]), "data": [
            {"b64_json": base64.b64encode(self.result_path(job_id, owner, i).read_bytes()).decode()}
            for i in range(len(record["outputs"]))]}

    def summary(self):
        rows = self.store.records()
        return {"queued": sum(row["status"] == "queued" for row in rows),
                "active": self.public(self.store.get(self.active_id)) if self.active_id and self.store.get(self.active_id) else None,
                "retained": len(rows), "storageBytes": self.store.usage(),
                "latestError": self.latest_error or next((row["error"] for row in reversed(rows) if row.get("error")), None),
                "statistics": summarize_jobs(rows, hourly_rate=self.s.gpu_hourly_rate or None)}

    def finish_cleanup(self, job_id):
        row = self.store.get(job_id)
        if not row or row["status"] in TERMINAL:
            return
        final = "cancelled" if row.get("cancel_requested") else row.get("pending_final", "failed")
        error = None if final == "cancelled" else row.get("pending_error") or {"code": "executor_interrupted", "message": "งานหยุดหลังคืนทรัพยากร GPU แล้ว"}
        row = self.store.update(job_id, status=final, stage=final, cleanup_pending=False,
                               completed_at=time.time(), error=error, prompt_id=None, progress=None)
        self.store.remove_inputs(job_id)
        self.wake.set()

    async def _work(self):
        while not self.shutting_down:
            rows = [row for row in self.store.records() if row["status"] not in TERMINAL
                    and not (row.get("cleanup_pending") and self.service._quarantined)]
            # Reattach first. Let single images pass fresh multi-image jobs,
            # then restore timestamp order after 30s to prevent starvation.
            now = time.time()
            rows.sort(key=lambda row: (not (row.get("submission_started") or row.get("cleanup_pending")),
                                       (row.get("request") or {}).get("n", 1) > 1 and now - row["created_at"] < 30,
                                       row["created_at"]))
            if not rows:
                self.wake.clear()
                try:
                    await asyncio.wait_for(self.wake.wait(), 60)
                except asyncio.TimeoutError:
                    self.store.cleanup()
                continue
            record = rows[0]
            self.active_id = record["id"]
            self.active_task = asyncio.create_task(self._run(record))
            try:
                await self.active_task
            except asyncio.CancelledError:
                if self.shutting_down:
                    raise
            except Exception as exc:
                # Never lose the worker because a malformed local file or disk I/O failed.
                log.error("image worker failure type=%s", type(exc).__name__)
                self.latest_error = {"code": "job_persistence_error", "message": "บันทึกสถานะงานไม่สำเร็จ; ตรวจพื้นที่จัดเก็บ"}
                await asyncio.sleep(1)
            finally:
                self.active_task = None
                self.active_id = None

    @managed_job
    async def _review(self, context, req):
        path = self.store.result_path(context.record, 0)
        if not path:
            raise BridgeError(502, "missing_output", "ไม่พบไฟล์ภาพที่บันทึก")
        context.stage("reviewing")
        try:
            slot = await self.service.acquire_gpu_slot(context.deadline)
            try:
                report = await self.service.mali.review(req.prompt, path, context.record.get("call_id"),
                                                        context.record.get("expanded"), req.images[0] if req.images else None)
            finally:
                self.service.release_gpu_slot(slot)
        except Exception as exc:
            log.warning("Mali review unavailable: %s", type(exc).__name__)
            context.update(reviewWarning="พู่กันสร้างภาพแล้ว แต่มะลิตรวจภาพไม่สำเร็จ")
        else:
            context.update(report=report)

    async def _run(self, record):
        context = JobExecution(self, record)
        try:
            if record.get("cleanup_pending"):
                await self.service.settle_cleanup(context)
                return
            if not record.get("started_at"):
                if time.time() - record["created_at"] > self.s.job_queue_timeout:
                    raise BridgeError(504, "queue_timeout", "งานรอคิวนานเกินเวลาที่กำหนด")
            req = self.store.request(record["id"])
            # A saved reply is terminal. A saved image can only need its visual review.
            if not req.mali or not (record.get("outputs") or record.get("reply")):
                await self.service.generate(req, context=context)
            if req.mali and req.review and context.record.get("outputs") and not context.record.get("report"):
                await self._review(context, req)
            context.update(status="completed", stage="completed", progress=100, completed_at=time.time(), prompt_id=None)
        except asyncio.CancelledError:
            if self.shutting_down:
                return  # retain journal for reattachment, no sampling-state claim
            if context.record.get("cleanup_pending"):
                context.update(status="cleanup_pending", stage="cleanup_pending", pending_final="cancelled",
                               error={"code": "cancellation_pending", "message": "รอยืนยันว่า ComfyUI หยุดงานแล้ว; คิว GPU ถูกพักไว้"})
            else:
                context.update(status="cancelled", stage="cancelled", progress=None, completed_at=time.time(), error=None)
        except Exception as exc:
            code = getattr(exc, "code", "internal_error")
            message = exc.message if isinstance(exc, BridgeError) else "งานภาพล้มเหลว; ตรวจ Diagnostics"
            error = {"code": code, "message": message}
            self.latest_error = error
            if self.recovery_slot is not None and (record.get("submission_started") or record.get("prompt_id")):
                # Missing/corrupt input files must not abandon a surviving GPU prompt.
                context.update(cleanup_pending=True, pending_final="failed", pending_error=error,
                               status="cleanup_pending", stage="cleanup_pending")
                await self.service.settle_cleanup(context)
                return
            if context.record.get("cleanup_pending"):
                context.update(status="cleanup_pending", stage="cleanup_pending", pending_final="failed", pending_error=error,
                               error={"code": "gpu_cleanup_unconfirmed", "message": "ยืนยันการหยุด GPU ไม่ได้; พักคิวไว้เพื่อป้องกันงานซ้อน"})
            else:
                context.update(status="failed", stage="failed", progress=None, completed_at=time.time(), error=error)
            log.warning("image job failed code=%s type=%s", code, type(exc).__name__)
        finally:
            if not self.shutting_down:
                row = self.store.get(record["id"])
                if row and row["status"] in TERMINAL:
                    context.record = row
                    # Preserve the measured ComfyUI interval. Total time includes
                    # queueing, Mali planning, handoff and optional visual review.
                    generated = row["metrics"].get("generation_seconds")
                    if row.get("reply") or not row.get("started_at"):
                        generated = 0.0
                    elif row["metrics"].get("recovered_executor"):
                        generated = None
                    context.metric(**context.profiler.summary(), total_seconds=max(0, time.time() - row["created_at"]),
                                   generation_seconds=generated)
                    self.store.remove_inputs(record["id"])
