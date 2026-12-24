"""One managed llama slot. Never treat HTTP liveness or SSE comments as inference."""
import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
import time

import httpx

from errors import BridgeError
from resource_manager import memory_info, gpu_info

MODEL = "qwen4-prompt"
SHORT_IDLE = 45
DRAIN = 5
POLL = 3


def sample(pid):
    """Fixed, local counters only. /proc/io need not include remote FUSE reads."""
    result = {}
    try:
        proc = Path("/proc") / str(pid)
        stat = (proc / "stat").read_text().rsplit(")", 1)[1].split()
        io = dict(line.split(": ") for line in (proc / "io").read_text().splitlines())
        result.update(processState=stat[0], majorFaults=int(stat[9]), cpuTicks=int(stat[11])+int(stat[12]),
                      readBytes=int(io["read_bytes"]), readChars=int(io["rchar"]))
    except (OSError, KeyError, IndexError, ValueError):
        pass
    gpu = gpu_info("0")
    ram = memory_info()
    return dict(result, gpuPercent=gpu.get("utilizationPercent"), vramFreeMiB=gpu.get("memoryFreeMiB"),
                ramAvailableBytes=ram.get("availableBytes"))


async def slot(client, base, idle=False):
    try:
        path = "/slots?fail_on_no_slot=1" if idle else "/slots"
        async with asyncio.timeout(2):
            response = await client.get(base + path, timeout=1.5)
            if response.status_code == 503 and idle:
                return {"is_processing": True}
            rows = response.raise_for_status().json()
        if isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict):
            return rows[0]
    except (httpx.HTTPError, TimeoutError, ValueError):
        pass
    return {}


async def available(server, client, seconds=None):
    deadline = time.monotonic() + (DRAIN if seconds is None else seconds)
    while server.alive:
        busy = (await slot(client, server.base, True)).get("is_processing")
        server.gpu.metrics["slotBusy"] = busy
        if busy is False and server.alive:
            return True
        if time.monotonic() >= deadline:
            break
        await asyncio.sleep(.2)
    return False


async def probe(server, client):
    """Small local text inference. No tools, remote providers or user input."""
    try:
        async with asyncio.timeout(40):
            r = await client.post(server.base + "/v1/chat/completions", timeout=38, json={
                "model": MODEL, "messages": [{"role": "user", "content": "Reply only OK"}],
                "temperature": 0, "max_tokens": 12, "chat_template_kwargs": {"enable_thinking": False}})
            value = r.raise_for_status().json()["choices"][0]["message"]["content"]
            if isinstance(value, str) and value.strip() and await available(server, client):
                return
    except (TimeoutError, httpx.HTTPError, ValueError, KeyError, TypeError, IndexError):
        pass
    raise BridgeError(503, "mali_probe", "มะลิไม่ผ่านการสร้างข้อความทดสอบหรือยังไม่คืน slot")


async def settle(server, client, borrowed=False, verify=False, stage=lambda _: None):
    if await available(server, client):
        if not verify:
            server.gpu.state(MODEL, "READY", server.child.pid)
            return
        try:
            await probe(server, client)
            server.gpu.state(MODEL, "READY", server.child.pid)
            return
        except BridgeError:
            pass
    if borrowed:
        raise BridgeError(503, "slot_busy", "มะลิยังไม่คืน slot รอให้งานภาพเสร็จก่อนกู้คืน")
    stage("recovering")
    server.gpu.state(MODEL, "RECOVERING")
    # Only the exclusive owner may restart, at most once. No user prompt replay.
    try:
        await server.sleep()
        await server.wake(client)
        metrics = server.gpu.metrics
        metrics["recoveries"] = metrics.get("recoveries", 0) + 1
    except Exception as exc:
        server.gpu.error(MODEL, exc)
        raise BridgeError(503, "recovery_failed", "กู้คืนไม่สำเร็จ · " +
                          getattr(exc, "message", "ตรวจ VRAM และ log มะลิใน Pod")) from exc


class Progress:
    def __init__(self, server, timer, stage, limit):
        self.server, self.timer, self.stage, self.limit = server, timer, stage, limit
        self.started = self.last = time.monotonic()
        self.metrics = server.gpu.metrics
        self.metrics.update(firstTokenSeconds=None, lastTokenSeconds=None, promptProcessed=0,
                            decoded=0, zeroGpuSamples=0, processingStarted=time.time())
        self.touch()

    def touch(self):
        self.last = time.monotonic()
        self.timer.reschedule(asyncio.get_running_loop().time() + self.limit)

    def token(self, frame):
        for choice in frame.get("choices") or []:
            delta = choice.get("delta") or {}
            if any(delta.get(k) for k in ("content", "reasoning_content", "reasoning", "tool_calls")):
                self.touch()
                self.metrics["lastTokenSeconds"] = round(self.last - self.started, 3)
                if self.metrics["firstTokenSeconds"] is None:
                    self.metrics["firstTokenSeconds"] = self.metrics["lastTokenSeconds"]
                    self.stage("generating")
                break

    async def monitor(self, client):
        while True:
            await asyncio.sleep(POLL)
            if not self.server.alive:
                self.timer.reschedule(asyncio.get_running_loop().time())
                return
            row, stats = await asyncio.gather(slot(client, self.server.base),
                                              asyncio.to_thread(sample, self.server.child.pid))
            m = self.metrics
            m.update(stats, slotBusy=row.get("is_processing"), idleSeconds=round(time.monotonic()-self.last, 2))
            m["zeroGpuSamples"] = m["zeroGpuSamples"] + 1 if stats["gpuPercent"] == 0 else 0
            if row.get("is_processing") is True:
                nxt = row.get("next_token")
                next_token = nxt[0] if isinstance(nxt, list) and nxt and isinstance(nxt[0], dict) else {}
                for key, value in (("promptProcessed", row.get("n_prompt_tokens_processed")),
                                   ("decoded", next_token.get("n_decoded"))):
                    if type(value) is int and value > m[key]:
                        m[key] = value
                        self.touch()


@asynccontextmanager
async def inference(server, client, body, tokens=None, borrowed=False, stage=lambda _: None):
    media = any(isinstance(m.get("content"), list) for m in body["messages"])
    limit = 180 if media else 120 if (tokens or 0) > 2048 else SHORT_IDLE
    server.gpu.state(MODEL, "PROCESSING")
    stage("waiting_first")
    timer = asyncio.timeout(None)
    try:
        async with timer:
            progress = Progress(server, timer, stage, limit)
            watch = asyncio.create_task(progress.monitor(client))
            try:
                yield progress
            finally:
                watch.cancel()
                await asyncio.gather(watch, return_exceptions=True)
    finally:
        expired = timer.expired()
        if expired:
            stage("stalled")
            server.gpu.metrics["lastStall"] = time.time()
        # The HTTP stream context is inside this guard and is closed before
        # drain. Retain the scheduler lock until drain/recovery finishes.
        cleanup = asyncio.create_task(settle(server, client, borrowed, expired, stage))
        try:
            await asyncio.shield(cleanup)
        except asyncio.CancelledError:
            await cleanup
            raise
        if expired:
            stage("ready")
            raise BridgeError(504, "mali_stalled", "ตรวจพบงานค้าง มะลิพร้อมแล้ว ไม่ส่งคำขอเดิมซ้ำ")
