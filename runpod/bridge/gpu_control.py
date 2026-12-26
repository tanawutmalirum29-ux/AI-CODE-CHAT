"""Admission and observed GPU state shared by the RunPod executors."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager, asynccontextmanager
from functools import wraps
import json
import os
from pathlib import Path
import re
import subprocess
import time

from resource_manager import MIB, gpu_info, collect_resources, image_admission_mib


@contextmanager
def pod_job():
    """A bootstrap takes this lock exclusively before stopping a managed service."""
    root = os.environ.get("AICC_LOCAL_ROOT")
    if not root or os.name != "posix":
        yield
        return
    import fcntl
    path = Path(root) / "runpod" / "gpu.lock"
    with os.fdopen(os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+") as file:
        try:
            fcntl.flock(file, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError as e:
            raise RuntimeError("กำลังเปลี่ยนชุด AI บน Pod") from e
        yield


def managed_job(run):
    @wraps(run)
    async def wrapped(*args, **kwargs):
        with pod_job():
            return await run(*args, **kwargs)
    return wrapped


def process_memory():
    """Return only per-PID allocations. PIDs can be hidden in GPU containers."""
    try:
        result = subprocess.check_output(["nvidia-smi", "-i", os.getenv("GPU_INDEX", "0"),
            "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
            timeout=3, stderr=subprocess.DEVNULL, text=True)
        return {int(p): int(m) for p, m in re.findall(r"(?m)^\s*(\d+),\s*(\d+)\s*$", result)}
    except (OSError, subprocess.SubprocessError):
        return {}


def pid_file(name):
    try:
        return int((Path(os.environ["AICC_LOCAL_ROOT"]) / "runpod/pids" / (name + (".child.pid" if name == "comfyui" else ".pid"))).read_text())
    except (KeyError, OSError, ValueError):
        return None


def cache_status():
    try:
        path = Path(os.environ["AICC_LOCAL_ROOT"]) / "runpod/runtime-status.json"
        rows = json.loads(path.read_text())
        return ", ".join(f"{name} {state}" for name, state in rows.items()
                         if re.fullmatch("[a-z0-9-]{1,48}", name) and state in
                         ("HIT", "MISS", "LOCAL", "OFF", "REBUILD", "ERROR"))[:500]
    except (KeyError, OSError, ValueError, AttributeError):
        return ""


def resident_memory(pid):
    """Break down RSS without reading argv, environment or mapped paths."""
    if not pid:
        return {}
    try:
        fields = {"RssAnon:": "rssAnonBytes", "RssFile:": "rssFileBytes"}
        rows = (Path("/proc") / str(pid) / "status").read_text().splitlines()
        return {fields[row[0]]: int(row[1])*1024 for row in map(str.split, rows)
                if len(row) == 3 and row[0] in fields and row[2] == "kB"}
    except (OSError, ValueError):
        return {}


class GPUManager:
    """The existing single ComfyUI slot owns all changes to model residency.
    A second, already warm llama server can be borrowed under a shared guard.
    No ComfyUI graph runs in parallel with another graph on this executor.
    """
    def __init__(self):
        self.models = {}
        self.metrics = {}
        self.pids = {}
        self.parallel = False
        self.chat_headroom = 4096
        self.guard = asyncio.Lock()

    def state(self, model, state, pid=None):
        if state == "IDLE":
            self.models.pop(model, None)
            self.pids.pop(model, None)
        else:
            self.models[model] = state
            if pid:
                self.pids[model] = pid

    def error(self, model, exc):
        self.state(model, "ERROR")
        self.metrics["lastError"] = getattr(exc, "code", None) or type(exc).__name__

    def timing(self, data):
        for k, name in [("prompt_per_second", "promptTps"), ("predicted_per_second", "generationTps")]:
            value = (data.get("timings") or {}).get(k)
            if type(value) in (float, int) and 0 <= value < 1e9:
                self.metrics[name] = round(value, 2)

    def snapshot(self):
        models, pids = self.models.copy(), self.pids.copy()
        used = process_memory() if pids else {}
        rows = [{"model": key, "state": state, "vramMiB": used.get(pids.get(key)),
                 **resident_memory(pids.get(key))}
                for key, state in models.items()]
        return {**self.metrics, "models": rows, "parallel": self.parallel, "cache": cache_status(),
                "state": next((s for s in ("ERROR", "RECOVERING", "UNLOADING", "WAITING_FOR_VRAM", "LOADING",
                                           "PROCESSING", "READY") if s in models.values()), "IDLE")}

    async def diagnostics(self):
        resources, status = await asyncio.gather(asyncio.to_thread(collect_resources),
                                                 asyncio.to_thread(self.snapshot))
        runtime = resources.get("runtime", {})
        resources["runtime"] = {k: runtime[k] for k in ("mode", "profile", "torch") if k in runtime}
        return {"status": "ok", "resources": resources, "gpuManager": status}

    @staticmethod
    def can_share(sample, model, size):
        # Limit co-residency to small, bounded image graphs. Require measured
        # free space *in addition to* the already allocated llama/model KV.
        free = sample.get("memoryFreeMiB")
        weight = model.get("sizeBytes")
        return bool(os.getenv("AICC_GPU_MODE", "auto") != "serial" and
                    model.get("family") != "video" and sample.get("available") and free and weight and
                    size[0] * size[1] <= 1024 * 1024 and free >= weight / MIB + 12 * 1024)

    @asynccontextmanager
    async def chat_slot(self, service, timeout, *, exclusive=False):
        # The guard pins an already-loaded server until the last streamed byte.
        # Never wait for the main slot while holding it.
        if self.parallel and not exclusive:
            async with self.guard:
                if self.parallel and service.mali.alive:
                    sample = await asyncio.to_thread(gpu_info)
                    if (sample.get("memoryFreeMiB") or 0) >= self.chat_headroom:
                        yield True
                        return
        slot = await service.acquire_gpu_slot(time.monotonic() + timeout)
        try:
            yield False
        finally:
            service.release_gpu_slot(slot)

    async def prepare_media(self, service, spec, plan, size, recovering=False):
        from errors import BridgeError
        comfy, mali = service.comfy, service.mali
        previous = getattr(comfy, "_active_model_id", None)
        started = time.monotonic()
        if recovering:
            self.state(spec.id, "PROCESSING", pid_file("comfyui"))
            return None, None
        released = None
        policy = plan.get("paint") or {}
        self.metrics["serialPaint"] = policy.get("serial", False)
        share = False
        if mali:
            # Wait for any borrowed chat before touching its process.
            async with self.guard:
                self.parallel = False
                # The preflight sample may predate a borrowed chat's KV growth.
                sample = await asyncio.to_thread(gpu_info) if mali.alive else {}
                reserve = policy.get("reserveMiB", 0)
                self.chat_headroom = 4096 + reserve
                warm = (mali.shared and getattr(comfy, "_loaded_model_id", None) == spec.id
                        and os.getenv("AICC_GPU_MODE") != "serial" and size[0] * size[1] <= 1024**2
                        and (sample.get("memoryFreeMiB") or 0) >= max(8192, policy.get("workspaceMiB", 0)) + self.chat_headroom)
                budget = {**sample, "memoryFreeMiB": max(0, (sample.get("memoryFreeMiB") or 0) - reserve)}
                if (mali.alive and not policy.get("serial") and
                        (warm or self.can_share(budget, plan.get("model", {}), size))):
                    mali.shared = True
                    share = True
                else:
                    if mali.shared and getattr(comfy, "_loaded_model_id", None) == spec.id:
                        released = await mali.sleep(keep_media=True)
                    else:
                        released = await mali.sleep()
                    previous = getattr(comfy, "_active_model_id", None)
        if previous and previous != spec.id:
            self.state(previous, "UNLOADING")
        if previous != spec.id:
            self.metrics.update(residency="unknown", loadedMiB=None, offloadedMiB=None)
        if (previous == spec.id and policy.get("mode") == "custom"
                and not policy.get("reusable") and getattr(comfy, "_loaded_model_id", None) == spec.id):
            await comfy.free_memory(wait=True)
        cold = await comfy.activate_model(spec.id)
        if previous and previous != spec.id:
            self.state(previous, "IDLE")
        if cold is not False or released:
            self.state(spec.id, "WAITING_FOR_VRAM")
            if os.getenv("RUNPOD_POD_ID"):
                # ComfyUI can partially load weights, but still needs a working
                # set. Do not mistake a successful POST /free for a CUDA sample.
                capacity = plan["resources"].get("gpu", {}).get("memoryTotalMiB")
                working = min(4096, int(image_admission_mib(capacity) * .75)) if policy else 4096
                minimum = working + max(int(plan["reserve_vram_gib"] * 1024), policy.get("reserveMiB", 0))
                deadline = time.monotonic() + 20
                while True:
                    free = (await asyncio.to_thread(gpu_info)).get("memoryFreeMiB")
                    if free is None:
                        raise BridgeError(503, "gpu_unknown", "ตรวจ VRAM ไม่ได้")
                    if free >= minimum:
                        break
                    if time.monotonic() >= deadline:
                        raise BridgeError(503, "gpu_busy", "VRAM ไม่พอหลังคืนโมเดลเดิม")
                    await asyncio.sleep(.3)
            self.metrics["switchSeconds"] = round(time.monotonic() - started, 3)
        self.state(spec.id, "LOADING" if cold else "PROCESSING", pid_file("comfyui"))
        if not share and policy:
            # Re-sample after releasing llama. Count likely CPU offload in
            # addition to image workspace, not as extra VRAM.
            from resource_manager import memory_info
            if os.getenv("RUNPOD_POD_ID"):
                ram = (await asyncio.to_thread(memory_info)).get("availableBytes")
                free = (await asyncio.to_thread(gpu_info)).get("memoryFreeMiB")
                weight = plan.get("model", {}).get("sizeBytes") or 0
                room = max(0, (free or 0) - policy.get("workspaceMiB", 0) - policy.get("reserveMiB", 0))
                # A warm job already owns the measured CUDA weights. Counting
                # them again as a new CPU allocation can reject a healthy GPU.
                if cold is False and previous == spec.id and policy.get("reusable"):
                    resident = self.metrics.get("loadedMiB") or 0
                    weight = max(0, weight - resident * MIB)
                if ram is None or ram < plan.get("ram_reserve_bytes", 0) + max(0, weight - room*MIB):
                    raise BridgeError(507, "system_ram_oom", "RAM ไม่พอสำหรับ offload และพื้นที่สำรอง")
        self.parallel = share
        return cold, released


def handoff_target(profile, before, tracked, total=None):
    # If PID namespaces differ we cannot attribute allocations. Use the same
    # minimum working set as the profile, then require its own kernel checks.
    required = {"duo": 34*1024, "qwen4": 34*1024, "coder": 12288,
                "hyperswap": 4096, "image": image_admission_mib(total), "video": 12000,
                "sulphur": 12000, "movie-image": 36*1024, "movie-video": 36*1024}.get(profile, 0)
    return max(required, before + tracked - 1024 if tracked else 0)


def verify_handoff(profile, target=None):
    deadline = time.monotonic() + 45
    while True:
        sample = gpu_info()
        free, total = sample.get("memoryFreeMiB"), sample.get("memoryTotalMiB")
        if free is None or total is None:
            raise SystemExit("อ่าน VRAM จาก nvidia-smi ไม่ได้ จึงไม่เปลี่ยนชุด AI")
        if target is None:
            pids = {pid_file(name) for name in ("comfyui", "qwen4-model", "coder-model")}
            tracked = sum(size for pid, size in process_memory().items() if pid in pids)
            minimum = handoff_target(profile, int(free), tracked, total)
            if minimum > total:
                raise SystemExit("GPU มี VRAM รวมไม่พอสำหรับชุดที่เลือก")
            return minimum
        if free >= target:
            return int(free)
        if time.monotonic() >= deadline:
            raise SystemExit(f"VRAM ว่าง {free} MiB ต้องการ {target} MiB ตรวจงานอื่นบน GPU")
        time.sleep(.5)


if __name__ == "__main__":
    import sys
    print(verify_handoff(os.environ["AICC_PROFILE"], int(sys.argv[1]) if len(sys.argv) > 1 else None))
