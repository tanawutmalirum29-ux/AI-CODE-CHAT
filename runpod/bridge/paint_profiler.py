"""Per-job observations. No prompts, tensors, paths or customer identifiers."""
import math
import time


def stage_name(node):
    if node == "AICCPaintLoad":
        return "preload"
    if "Loader" in node:
        return "loader"
    if "TextEncode" in node:
        return "text"
    if "Latent" in node or "VAEEncode" in node or node == "LoadImage":
        return "latent"
    if "Sampler" in node:
        return "sampling"
    if "VAEDecode" in node:
        return "decode"
    if node in ("SaveImage", "PreviewImage"):
        return "saving"
    return None


class Profiler:
    def __init__(self):
        self.current = self.last_step = self.step_number = self.previous_sample = None
        self.steps = []
        self.durations = {}
        self.sums = {}
        self.counts = {}
        self.idle = None
        self.last_cpu = None

    def enter(self, node=None):
        now = time.monotonic()
        if self.current:
            stage, start = self.current
            self.durations[stage] = self.durations.get(stage, 0) + now - start
        name = stage_name(node) if node else None
        self.current = (name, now) if name else None
        self.last_step = now if name == "sampling" else None
        self.step_number = 0

    def step(self, number):
        now = time.monotonic()
        if self.last_step is None or number <= self.step_number:
            return
        if number == self.step_number + 1 and len(self.steps) < 512:
            self.steps.append(round(now - self.last_step, 4))
        self.step_number = number
        self.last_step = now

    def sample(self, resources):
        gpu, now = resources.get("gpu", {}), time.monotonic()
        def measure(k, n):
            if type(n) in (int, float) and math.isfinite(n) and n >= 0:
                self.sums[k] = self.sums.get(k, 0) + n
                self.counts[k] = self.counts.get(k, 0) + 1
        measure("vram_mib", gpu.get("memoryUsedMiB"))
        measure("power_w", gpu.get("powerW"))
        utilization = gpu.get("utilizationPercent")
        measure("gpu_percent", utilization)
        previous = self.previous_sample
        if previous and utilization is not None and previous[1] is not None and now - previous[0] <= 10:
            self.idle = (self.idle or 0) + (now - previous[0] if previous[1] == utilization == 0 else 0)
        self.previous_sample = (now, utilization)
        cpu = resources.get("cpu", {})
        if cpu.get("totalTicks") and cpu.get("idleTicks") is not None:
            current = cpu["totalTicks"], cpu["idleTicks"]
            if self.last_cpu:
                elapsed = current[0] - self.last_cpu[0]
                if elapsed > 0:
                    measure("cpu_percent", 100 * (1 - (current[1] - self.last_cpu[1]) / elapsed))
            self.last_cpu = current

    def summary(self):
        return {"stage_seconds": {k: round(v, 4) for k, v in self.durations.items()},
                "sampling_step_seconds": self.steps.copy(),
                "stage_measurement": "ComfyUI event intervals, may include lazy loading and event delivery",
                "sampled_idle_seconds": round(self.idle, 3) if self.idle is not None else None,
                "sample_counts": self.counts.copy(),
                **{"average_" + k: round(v / self.counts[k], 3) for k, v in self.sums.items()}}
