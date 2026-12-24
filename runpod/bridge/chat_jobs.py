"""Bounded, owner-scoped SSE replay. No prompts or responses written to disk."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import hashlib
import json
import re
import time
import uuid

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from chat_runtime import estimate_prompt, validate_media
from gpu_control import GPUManager, pod_job
from mali_config import context_size, next_context
from mali_process import standalone
from mali_watch import inference, available
from errors import BridgeError

MODEL = "qwen4-prompt"
MAX_BYTES = 24 * 1024 * 1024
DONE = {"completed", "cancelled", "failed"}
HEADERS = {"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"}


@dataclass
class Job:
    owner: str
    key: str
    digest: str
    id: str = field(default_factory=lambda: str(uuid.uuid4()))
    created: float = field(default_factory=time.monotonic)
    status: str = "queued"
    events: list = field(default_factory=list)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    task: asyncio.Task | None = None
    ended: float = 0
    size: int = 0
    error: str | None = None
    watchers: int = 0
    context: int = 0
    requested_context: int = 0
    timer: asyncio.TimerHandle | None = None

    progress: object = None
    stages: list = field(default_factory=lambda: ["queued"])

    def update(self, status):
        if status not in DONE and self.status != status:
            self.stages.append(status)
        self.status = status
        if status in DONE:
            self.ended = time.monotonic()
            if self.timer:
                self.timer.cancel()
        self.changed.set()

    def cancel(self):
        if self.status not in DONE and self.task and not self.task.cancelling():
            self.task.cancel()

    def lease(self):
        if self.timer:
            self.timer.cancel()
        # A lost client can reconnect. An abandoned request cannot run indefinitely.
        if not self.watchers and not self.ended:
            self.timer = asyncio.get_running_loop().call_later(90, self.cancel)

    def info(self):
        return {"id": self.id, "status": self.status, "cursor": len(self.events), "error": self.error}


class Chats:
    def __init__(self, base, service=None):
        self.base = base
        self.service = service
        self.gpu = service.gpu if service else GPUManager()
        self.mali = service.mali if service else standalone(self.gpu, base)
        self.lock = asyncio.Lock()
        self.jobs = {}

    async def start_control(self):
        # Local-only, never routed through the authenticated web or QR APIs.
        import os
        if not self.mali or not os.getenv("AICC_RUN_ID"):
            return
        self.control = await asyncio.start_unix_server(self._recover, str(self.mali.home.parent / "mali.sock"))
        if os.getenv("AICC_STARTED", "").isdigit():
            self.gpu.metrics["startupSeconds"] = round(time.time()-int(os.environ["AICC_STARTED"]), 2)
        if self.mali.alive:
            async with httpx.AsyncClient(trust_env=False) as client:
                if await available(self.mali, client):
                    self.gpu.state(MODEL, "READY", self.mali.child.pid)

    async def _recover(self, reader, writer):
        import os
        from mali_watch import sample, settle
        def say(text):
            writer.write((text + "\n").encode())
        try:
            if await asyncio.wait_for(reader.readline(), 2) != (os.getenv("AICC_PROFILE", "") + "\n").encode():
                say("โปรไฟล์ไม่ตรงกับบริการที่เปิดอยู่")
                return
            mali = self.mali
            stats = await asyncio.to_thread(sample, mali.child.pid if mali.alive else 0)
            free = stats["vramFreeMiB"]
            say(f"GPU {stats['gpuPercent']}% · VRAM ว่าง {free} MiB · RAM ว่าง {stats['ramAvailableBytes']} ไบต์")
            from resource_manager import memory_info
            from gpu_control import resident_memory
            ram = await asyncio.to_thread(memory_info)
            if "fileBytes" in ram:
                say(f"RAM โปรแกรม {ram['anonBytes']/2**30:.2f} GiB · ข้อมูลไฟล์ {ram['fileBytes']/2**30:.2f} GiB"
                    f" · คาดว่าคืนได้ {ram['inactiveCleanBytes']/2**30:.2f} GiB")
            if mali.alive:
                rss = resident_memory(mali.child.pid)
                if "rssAnonBytes" in rss and "rssFileBytes" in rss:
                    say(f"มะลิใช้ RAM โปรแกรม {rss['rssAnonBytes']/2**30:.2f} GiB · แมปไฟล์ {rss['rssFileBytes']/2**30:.2f} GiB")
                if "cudaModelMiB" in self.gpu.metrics:
                    say(f"บัฟเฟอร์โมเดล GPU {self.gpu.metrics['cudaModelMiB']:.0f} MiB")
            if free is None:
                say("ตรวจ VRAM ไม่ได้ ยังไม่เปลี่ยนโมเดล")
                return
            if (self.lock.locked() or self.gpu.guard.locked() or
                    self.service and (not self.service.free_slots or self.service.waiting)
                    or any(not job.ended for job in self.jobs.values())):
                say("มีงานอยู่ รักษางานและการเชื่อมต่อเดิมไว้ ระบบเฝ้าตรวจงานค้างอัตโนมัติ")
                return
            with pod_job():
                async with self.slot(True), httpx.AsyncClient(trust_env=False) as client:
                    if mali.alive:
                        idle = await available(mali, client, 0)
                        say(f"ตรวจ PID {mali.child.pid} · slot " + ("ว่าง" if idle else "ยังไม่ยืนยันว่าว่าง"))
                        await settle(mali, client, verify=True)
                    else:
                        say("มะลิพักอยู่ กำลังโหลดจากไฟล์เดิม")
                        await mali.wake(client)
                    say("มะลิสร้างข้อความทดสอบแล้วและคืน slot พร้อมใช้งาน")
        except Exception as exc:
            say("กู้คืนไม่สำเร็จ · " + getattr(exc, "message", "ตรวจบริการและหน่วยความจำใน Pod"))
        finally:
            writer.close()
            await writer.wait_closed()

    async def close(self):
        if getattr(self, "control", None):
            self.control.close()
            await self.control.wait_closed()
        for job in self.jobs.values():
            job.cancel()
        await asyncio.gather(*(j.task for j in self.jobs.values() if j.task), return_exceptions=True)

    @asynccontextmanager
    async def slot(self, exclusive=False):
        if self.service:
            async with self.gpu.chat_slot(self.service, min(120, self.service.s.job_queue_timeout), exclusive=exclusive) as borrowed:
                yield borrowed
        else:
            await asyncio.wait_for(self.lock.acquire(), 120)
            try:
                yield False
            finally:
                self.lock.release()

    @asynccontextmanager
    async def upstream(self, job, body):
        from pod_chat import output_budget, qwen_context, qwen_prompt_tokens
        policy = body.pop("aicc_context", None)
        exclusive = bool(policy and (policy == "auto" or not self.mali or policy != self.mali.context))
        with pod_job():
            async with self.slot(exclusive) as borrowed, httpx.AsyncClient(timeout=210, trust_env=False) as client:
                self.gpu.metrics["queueSeconds"] = round(time.monotonic() - job.created, 3)
                if not self.mali or not self.mali.alive:
                    if self.service and getattr(self.service.comfy, "_loaded_model_id", None):
                        job.update("releasing")
                    job.update("loading")
                try:
                    async with asyncio.timeout(305):
                        if self.mali:
                            if borrowed:
                                # Never restart a borrowed process alongside a running image.
                                if not await available(self.mali, client):
                                    raise BridgeError(503, "slot_busy", "รอ slot มะลิระหว่างงานภาพ")
                            elif type(policy) is int and not self.mali.alive and policy != self.mali.context:
                                # A cold Pod can start at the requested allocation directly.
                                # Do not read all GGUF shards just to tokenize at the old size.
                                job.requested_context = policy
                                job.update("resizing")
                                await self.mali.resize(client, policy)
                            else:
                                await self.mali.wake(client)
                            job.update("loaded")
                        job.update("processing")
                        context = await qwen_context(client, self.base)
                        self.gpu.metrics["context"] = context
                    media = any(isinstance(m.get("content"), list) for m in body["messages"])
                    try:
                        tokens = estimate_prompt(body) if media else await qwen_prompt_tokens(client, self.base, body)
                    except (KeyError, TypeError, ValueError, httpx.HTTPStatusError):
                        # Older templates do not support /apply-template.
                        tokens = estimate_prompt(body) if policy else None
                    requested = body.get("max_tokens", body.get("max_completion_tokens"))
                    if policy:
                        target = next_context(context, tokens, policy, requested, bool(body.get("tools")))
                        if tokens >= target - 16:
                            raise HTTPException(400, f"ข้อความใช้ราว {tokens} โทเคน เกิน Context {target} กรุณาเลือกขนาดใหญ่ขึ้นหรือย่อข้อความ")
                        if target != context:
                            if borrowed or not self.mali:
                                raise HTTPException(400, "Pod นี้ยังเปลี่ยน Context ไม่ได้")
                            job.requested_context = target
                            job.update("resizing")
                            await self.mali.resize(client, target)
                            job.update("loaded")
                            job.update("processing")
                            context = self.mali.context
                        job.context = context
                    if tokens is not None and (not media or tokens < context - 16):
                        body["max_tokens"] = output_budget(context, tokens, requested)
                    if "max_tokens" in body:
                        body.pop("max_completion_tokens", None)
                    guard = (inference(self.mali, client, body, tokens, borrowed, job.update)
                             if self.mali else asyncio.timeout(180))
                    async with guard as progress:
                        job.progress = progress if self.mali else None
                        async with client.stream("POST", self.base + "/v1/chat/completions", json=body) as reply:
                            yield reply
                except (asyncio.CancelledError, GeneratorExit):
                    if self.mali and not self.mali.alive:
                        self.gpu.state(MODEL, "IDLE")
                    raise
                except Exception as exc:
                    if getattr(exc, "code", "") != "mali_stalled" and not isinstance(exc, HTTPException):
                        self.gpu.error(MODEL, exc)
                    raise

    async def produce(self, job, body):
        try:
            async with self.upstream(job, body) as reply:
                reply.raise_for_status()
                async for line in reply.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    frame = json.loads(data)
                    if frame.get("error"):
                        raise ValueError("upstream")
                    if job.progress:
                        job.progress.token(frame)
                    self.gpu.timing(frame)
                    job.size += len(line.encode())
                    if job.size > 4 * 1024 * 1024 or len(job.events) >= 65536:
                        raise ValueError("output limit")
                    job.events.append(data)
                    job.changed.set()
                else:
                    raise ValueError("incomplete stream")
            if self.mali and self.gpu.models.get(MODEL) == "READY":
                job.update("ready")
            job.update("completed")
        except asyncio.CancelledError:
            job.update("cancelled")
        except Exception as exc:
            job.error = (exc.detail if isinstance(exc, HTTPException) and exc.status_code == 400
                         else getattr(exc, "message", None) or "มะลิหยุดตอบ ตรวจสถานะ GPU และ Context")
            job.update("failed")

    def start(self, job, body):
        job.task = asyncio.create_task(self.produce(job, body))
        # A cancellation before produce's first instruction still needs a terminal state.
        def finished(task):
            if task.cancelled():
                job.update("cancelled")
            if job.key:
                asyncio.get_running_loop().call_later(600, self.jobs.pop, job.id, None)
        job.task.add_done_callback(finished)

    async def events(self, job, cursor=0, direct=False):
        job.watchers += 1
        job.lease()
        try:
            yield b": connected\n\n"
            announced = stages = 0
            while True:
                job.changed.clear()
                if not direct and stages < len(job.stages):
                    pending = job.stages[stages:] if not cursor else job.stages[-1:]
                    stages = len(job.stages)
                    for stage in pending:
                        if stage != "resizing":
                            yield ("data: " + json.dumps({"aicc_stage": stage}) + "\n\n").encode()
                if not direct and job.context and announced != job.context:
                    announced = job.context
                    yield ("data: " + json.dumps({"aicc_stage":"context", "tokens":announced}) + "\n\n").encode()
                elif not direct and job.status == "resizing" and not announced:
                    announced = -1
                    yield ("data: " + json.dumps({"aicc_stage":"resizing", "tokens":job.requested_context}) + "\n\n").encode()
                while cursor < len(job.events):
                    yield ("id: " + str(cursor + 1) + "\ndata: " + job.events[cursor] + "\n\n").encode()
                    cursor += 1
                if job.ended:
                    if job.status != "completed":
                        payload = {"error": {"message": job.error or "ยกเลิกงานแล้ว", "code": job.status}}
                        yield ("data: " + json.dumps(payload) + "\n\n").encode()
                    yield b"data: [DONE]\n\n"
                    return
                try:
                    await asyncio.wait_for(job.changed.wait(), 10)
                except asyncio.TimeoutError:
                    yield b": heartbeat\n\n"
        finally:
            job.watchers -= 1
            if direct:
                job.cancel()
            else:
                job.lease()

    def register(self, app, auth):
        def owner(request):
            auth(request)
            return request.headers.get("x-bridge-owner", "")

        async def parse(request):
            from pod_chat import apply_mali_prompt
            data = bytearray()
            async for chunk in request.stream():
                if len(data) + len(chunk) > MAX_BYTES:
                    raise HTTPException(413, "Payload too large")
                data.extend(chunk)
            try:
                body = json.loads(data)
                if not isinstance(body, dict) or body.get("model") != MODEL or not body.get("messages"):
                    raise ValueError()
                validate_media(body["messages"])
            except (ValueError, UnicodeError):
                raise HTTPException(400, "Invalid chat request")
            policy = body.pop("aicc_context", None)
            if policy is not None:
                if request.url.path != "/v1/chat/jobs" or not self.mali:
                    raise HTTPException(400, "Pod นี้ยังไม่รองรับการปรับ Context จากแชท")
                if policy != "auto" and (type(policy) is not int or not 4096 <= policy <= 1048576):
                    raise HTTPException(400, "Context ต้องเป็น auto หรือจำนวนเต็ม 4096–1048576")
                body["aicc_context"] = "auto" if policy == "auto" else context_size(policy)
            apply_mali_prompt(body["messages"])
            body.setdefault("temperature", .4)
            body["chat_template_kwargs"] = {"enable_thinking": False}
            return body, hashlib.sha256(data).hexdigest()

        @app.post("/v1/chat/completions")
        async def chat(request: Request):
            principal = owner(request)
            body, digest = await parse(request)
            job = Job(principal, "", digest)
            if body.get("stream"):
                async def stream():
                    self.start(job, body)
                    try:
                        async for data in self.events(job, direct=True):
                            yield data
                    finally:
                        job.cancel()
                return StreamingResponse(stream(), media_type="text/event-stream", headers=HEADERS)

            async def run():
                async with self.upstream(job, body) as reply:
                    await reply.aread()
                    data = reply.json()
                    if reply.is_success:
                        self.gpu.timing(data)
                    return JSONResponse(data, status_code=reply.status_code, headers=HEADERS)
            task = asyncio.create_task(run())
            try:
                while not task.done():
                    await asyncio.wait([task], timeout=.5)
                    if not task.done() and await request.is_disconnected():
                        raise HTTPException(499, "Disconnected")
                return task.result()
            except BridgeError as exc:
                raise HTTPException(exc.status, exc.message)
            except (httpx.HTTPError, ValueError, TimeoutError):
                raise HTTPException(503, "มะลิไม่พร้อม")
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

        @app.post("/v1/chat/jobs")
        async def submit(request: Request):
            principal = owner(request)
            key = request.headers.get("idempotency-key", "")
            if not re.fullmatch(r"[a-zA-Z0-9_.:-]{8,128}", key):
                raise HTTPException(400, "Missing or invalid Idempotency-Key")
            body, digest = await parse(request)
            body["stream"] = True
            for id, existing in list(self.jobs.items()):
                if existing.ended and time.monotonic() - existing.ended > 600:
                    del self.jobs[id]
                elif existing.owner == principal and existing.key == key:
                    if existing.digest != digest:
                        raise HTTPException(409, "Idempotency-Key conflict")
                    existing.lease()
                    return JSONResponse(existing.info(), headers=HEADERS)
            if len(self.jobs) >= 128 or sum(not j.ended for j in self.jobs.values()) >= 8:
                raise HTTPException(429, "Queue full")
            job = Job(principal, key, digest)
            self.jobs[job.id] = job
            self.start(job, body)
            job.lease()
            return JSONResponse(job.info(), status_code=202, headers=HEADERS)

        def lookup(request, job_id):
            principal = owner(request)
            job = self.jobs.get(job_id)
            if not job or job.owner != principal:
                raise HTTPException(404, "Unknown chat job")
            job.lease()
            return job

        @app.get("/v1/chat/jobs/{job_id}")
        async def status(job_id: str, request: Request):
            return JSONResponse(lookup(request, job_id).info(), headers=HEADERS)

        @app.delete("/v1/chat/jobs/{job_id}")
        async def cancel(job_id: str, request: Request):
            job = lookup(request, job_id)
            job.cancel()
            await asyncio.shield(asyncio.gather(job.task, return_exceptions=True))
            if job.task.cancelled():
                job.update("cancelled")
            return JSONResponse(job.info(), headers=HEADERS)

        @app.get("/v1/chat/jobs/{job_id}/events/{cursor}")
        async def resume(job_id: str, cursor: int, request: Request):
            job = lookup(request, job_id)
            if not 0 <= cursor <= len(job.events):
                raise HTTPException(400, "Invalid cursor")
            return StreamingResponse(self.events(job, cursor), media_type="text/event-stream", headers=HEADERS)
