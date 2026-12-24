"""Shared llama.cpp lifecycle for duo and the standalone private gateway."""
from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import time

import httpx

from errors import BridgeError
from mali_watch import available, probe, settle, sample
from mali_config import context_size, check_context, log_summary, check_offload
from resource_manager import MALI_FREE_MIB, gpu_info

MODEL = "qwen4-prompt"
log = logging.getLogger("bridge.mali")
# On Linux, a supervisor restart must not leave an orphan consuming the GPU.
# Set the death signal before exec, in a new interpreter (no preexec_fn in threads).
EXEC_CHILD = """
import ctypes, os, signal, sys
if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != int(sys.argv[1]):
    sys.exit(1)
os.execv(sys.argv[2], sys.argv[2:])
"""


class MaliServer:
    native = None

    @property
    def logfile(self):
        return self.home / ("duo.log" if self.comfy else "llama.log")

    @property
    def alive(self):
        return self.child is not None and self.child.poll() is None

    async def memory(self):
        free = (await asyncio.to_thread(gpu_info, "0")).get("memoryFreeMiB")
        if not isinstance(free, (int, float)):
            raise BridgeError(503, "gpu_unknown", "ตรวจ VRAM ไม่ได้ ตรวจ nvidia-smi ใน Pod")
        return free

    async def stop(self):
        child = self.child
        if child is None:
            return
        if child.poll() is None:
            child.terminate()
            try:
                await asyncio.to_thread(child.wait, timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                await asyncio.to_thread(child.wait, timeout=5)
        self.pid_file.unlink(missing_ok=True)
        self.gpu.pids.pop(MODEL, None)
        self.child = None

    async def sleep(self, *, keep_media=False):
        # An interrupted release must be verified again on the next job.
        if self.baseline:
            self.gpu.state(MODEL, "UNLOADING")
        # A measured PID lets us drop only llama while leaving a known
        # compatible image graph warm. With hidden PIDs, reclaim both.
        if keep_media and self.shared and self.alive and self.baseline:
            from gpu_control import process_memory
            allocated = (await asyncio.to_thread(process_memory)).get(self.child.pid)
            if allocated and allocated >= MALI_FREE_MIB * .5:
                before = await self.memory()
                self.baseline = before + allocated
                self.shared = False
        await self.stop()
        if self.shared:
            await self.release_comfy()
            self.shared = False
        if self.baseline:
            self.gpu.state(MODEL, "WAITING_FOR_VRAM")
            deadline = time.monotonic() + 20
            while (free := await self.memory()) < self.baseline - 1024:
                if time.monotonic() >= deadline:
                    raise BridgeError(503, "gpu_busy", "VRAM ยังไม่คืนหลังพักมะลิ ตรวจโปรเซสอื่นบน GPU")
                await asyncio.sleep(.5)
            log.info("Mali stopped, %d MiB VRAM free", free)
            self.baseline = 0
            self.gpu.state(MODEL, "IDLE")
            return free

    async def release_comfy(self):
        previous = getattr(self.comfy, "_active_model_id", None)
        if previous:
            self.gpu.state(previous, "UNLOADING")
        if not getattr(self.comfy, "_verified_empty", False):
            await self.comfy.free_memory(wait=True)
        self.gpu.metrics.update(residency="released", loadedMiB=None, offloadedMiB=None)
        if previous:
            self.gpu.state(previous, "IDLE")

    async def wake(self, client):
        if self.alive:
            await settle(self, client)
            return
        switch = time.monotonic()
        await self.sleep()
        if self.comfy:
            queue = await self.comfy.queue_state()
            if queue.get("queue_running") != [] or queue.get("queue_pending") != []:
                raise BridgeError(503, "gpu_busy", "คิว ComfyUI ยังไม่ว่าง จึงยังไม่ปลุกมะลิ")
            # Reverse handoff on a large card. Only reuse an observed
            # footprint for this exact context. No blind two-model startup.
            footprint = self.gpu.metrics.get("maliFootprintMiB")
            if (getattr(self.comfy, "_loaded_model_id", None) and footprint
                    and os.getenv("AICC_GPU_MODE") != "serial" and not self.gpu.metrics.get("serialPaint")
                    and self.gpu.metrics.get("footprintContext") == self.context
                    and await self.memory() >= max(footprint, MALI_FREE_MIB) + 8192):
                self.shared = True
            else:
                await self.release_comfy()
        self.gpu.state(MODEL, "WAITING_FOR_VRAM")
        deadline = time.monotonic() + 20
        while (free := await self.memory()) < MALI_FREE_MIB:
            if time.monotonic() >= deadline:
                raise BridgeError(503, "gpu_busy", "VRAM ว่างไม่พอสำหรับมะลิ ตรวจ nvidia-smi และคิว ComfyUI")
            await asyncio.sleep(.3)
        started = time.monotonic()
        self.gpu.state(MODEL, "LOADING")
        if self.comfy:
            from port_cleanup import ensure_free
            await asyncio.to_thread(ensure_free, self.port)
        log.info("Starting Mali, %d MiB VRAM free", free)
        self.baseline = free
        env = {k: os.environ[k] for k in ("HOME", "PATH", "LD_LIBRARY_PATH", "CUDA_HOME", "LANG") if k in os.environ}
        env["CUDA_VISIBLE_DEVICES"] = "0"
        for name in ("AICC_HOME", "AICC_LOCAL_ROOT", "AICC_RUN_ID"):
            if name in os.environ:
                env[name] = os.environ[name]
        try:
            with (self.logfile).open("wb") as logfile:
                self.child = subprocess.Popen([sys.executable, "-c", EXEC_CHILD, str(os.getpid()), *self.command],
                                              env=env, stdin=subprocess.DEVNULL, stdout=logfile, stderr=subprocess.STDOUT)
            self.pid_file.write_text(str(self.child.pid) + "\n")
            self.gpu.state(MODEL, "LOADING", self.child.pid)
            deadline = time.monotonic() + 240
            progress_at = started
            previous = None
            self.gpu.metrics["loadCount"] = self.gpu.metrics.get("loadCount", 0) + 1
            while self.child.poll() is None and time.monotonic() < deadline:
                try:
                    if (await client.get(self.base + "/health", timeout=3)).is_success:
                        models = (await client.get(self.base + "/v1/models", timeout=5)).raise_for_status().json()
                        row = next((r for r in models["data"] if r["id"] == MODEL), None)
                        if row and self.child.poll() is None:
                            props = (await client.get(self.base + "/props", timeout=5)).raise_for_status().json()
                            check_context(self.context, props["default_generation_settings"]["n_ctx"], row.get("meta") or {})
                            self.native = (row.get("meta") or {}).get("n_ctx_train")
                            summary = log_summary(self.logfile)
                            try:
                                check_offload(summary)
                            except ValueError as exc:
                                raise BridgeError(503, "incomplete_offload", str(exc)) from exc
                            if self.comfy:
                                after = await self.memory()
                                if after < 1024:
                                    raise BridgeError(503, "gpu_busy", "VRAM ไม่พอหลังโหลดมะลิ")
                                if free - after >= MALI_FREE_MIB * .5:
                                    self.gpu.metrics.update(maliFootprintMiB=round(free-after), footprintContext=self.context)
                            self.gpu.metrics.update(summary, context=self.context, loadSeconds=round(time.monotonic()-started, 3),
                                                    switchSeconds=round(time.monotonic()-switch, 3))
                            if not await available(self, client):
                                raise BridgeError(503, "slot_busy", "มะลิยังไม่คืน slot หลังโหลด")
                            self.gpu.state(MODEL, "PROCESSING")
                            await probe(self, client)
                            self.gpu.state(MODEL, "READY", self.child.pid)
                            return
                except httpx.HTTPError:
                    pass
                if time.monotonic() - started > 5:
                    observed = await asyncio.to_thread(sample, self.child.pid)
                    self.gpu.metrics.update(observed, loadingSeconds=round(time.monotonic()-started, 2))
                    # FUSE can leave read_bytes at zero. Count complete MiB
                    # returned by read() while loading, not tiny health probes.
                    progress = (observed.get("readChars", 0) >> 20, observed.get("readBytes"), observed.get("majorFaults"),
                                observed.get("vramFreeMiB"), self.logfile.stat().st_size)
                    if previous != progress:
                        previous, progress_at = progress, time.monotonic()
                    if time.monotonic() - progress_at > 90:
                        raise BridgeError(503, "load_stalled", "มะลิไม่คืบหน้าระหว่างโหลด ตรวจ I/O และ VRAM")
                await asyncio.sleep(.5)
            raise BridgeError(503, "mali_start", "เปิดมะลิไม่สำเร็จ ตรวจ log ของมะลิใน Pod")
        except BaseException:
            await self.stop()
            raise

    async def resize(self, client, target):
        """Called only while holding the exclusive model slot. Never re-run a prompt."""
        target = context_size(target)
        previous = self.context
        if target == previous:
            return
        if self.native and target > int(self.native):
            raise BridgeError(400, "context_limit", f"โมเดลรองรับ Context สูงสุด {self.native} โทเคน")
        # Use observed KV allocation as a conservative guard. The actual
        # load, /props, layer offload and free VRAM checks remain authoritative.
        kv = self.gpu.metrics.get("kvMiB")
        if target > previous and kv and not self.shared and self.alive:
            if await self.memory() < kv * (target / previous - 1) + 1024:
                raise BridgeError(409, "context_memory", f"VRAM อาจไม่พอสำหรับ {target} โทเคน ยังใช้ {previous}")
        arg = self.command.index("--ctx-size") + 1
        try:
            await self.sleep()
            self.context = target
            self.command[arg] = str(target)
            await self.wake(client)
            if await self.memory() < 1024:
                raise BridgeError(503, "context_memory", "VRAM สำรองหลังเปลี่ยน Context ไม่พอ")
        except BaseException as exc:
            self.context = previous
            self.command[arg] = str(previous)
            self.gpu.metrics["context"] = previous
            # Cancelled requests leave the previous recipe ready for the next
            # wake, without running another lengthy load for an abandoned job.
            await self.stop()
            if isinstance(exc, asyncio.CancelledError):
                raise
            try:
                async with asyncio.timeout(300):
                    await self.wake(client)
            except Exception as rollback:
                raise BridgeError(503, "context_restore", "โหลด Context เดิมกลับไม่สำเร็จ ตรวจ VRAM และ log มะลิ") from rollback
            raise BridgeError(409, "context_resize", f"โหลด Context {target} ไม่สำเร็จ กลับมาใช้ {previous} แล้ว") from exc


class InitialServer:
    """Track the already tested installer process by pidfd, never by PID alone."""
    def __init__(self, pid, command):
        self.pid = pid
        self.fd = os.pidfd_open(pid)
        try:
            if (Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")[:-1] != list(map(os.fsencode, command))
                    or Path(f"/proc/{pid}/exe").resolve() != Path(command[0]).resolve()):
                raise ValueError("Unexpected Mali executable")
            self.monitor = select.poll()
            self.monitor.register(self.fd, select.POLLIN)
        except BaseException:
            os.close(self.fd)
            raise

    def poll(self):
        if self.fd is None:
            return 0
        if self.monitor.poll(0):
            os.close(self.fd)
            self.fd = None
            return 0
        return None

    def wait(self, timeout):
        if self.fd is not None and not self.monitor.poll(int(timeout * 1000)):
            raise subprocess.TimeoutExpired("llama-server", timeout)
        return self.poll()

    def terminate(self):
        try:
            signal.pidfd_send_signal(self.fd, signal.SIGTERM)
        except ProcessLookupError:
            pass

    def kill(self):
        try:
            signal.pidfd_send_signal(self.fd, signal.SIGKILL)
        except ProcessLookupError:
            pass


def standalone(gpu, base):
    if not os.getenv("AICC_MALI_LAUNCH"):
        return None
    # This configuration is passed by the local installer, never by HTTP.
    try:
        config = json.loads(os.environ["AICC_MALI_LAUNCH"])
        server = MaliServer()
        server.home = Path(os.environ["AICC_LOCAL_ROOT"]) / "runpod/qwen4-prompt"
        server.pid_file = server.home.parent / "pids/qwen4-model.pid"
        server.port = int(base.rsplit(":", 1)[1])
        server.base, server.gpu = base, gpu
        server.comfy, server.shared = None, False
        server.command = config["command"]
        server.context = context_size(server.command[server.command.index("--ctx-size") + 1])
        server.baseline = int(config["baseline"])
        if not hasattr(signal, "pidfd_send_signal"):
            return None
        server.child = InitialServer(int(config["pid"]), server.command)
        gpu.metrics.update(log_summary(server.logfile), context=server.context, loadCount=1,
                           loadSeconds=config.get("loadSeconds"))
        return server
    except (KeyError, AttributeError, ValueError, OSError, IndexError) as exc:
        log.warning("Live context control unavailable (%s)", type(exc).__name__)
        return None
