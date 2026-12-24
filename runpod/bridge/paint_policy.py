"""Admission policy, separate from ComfyUI's process-wide startup flags."""
from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
import tempfile

from resource_manager import MIB

MODES = ("auto", "maximum_speed", "maximum_quality", "low_vram", "cost_efficient", "stability", "custom")
PAINTER = "qwen-rapid-aio-nsfw-v23"


def fingerprint(plan, size, kind):
    r = plan["resources"]
    gpu, rt = r.get("gpu") or {}, r.get("runtime") or {}
    model = plan.get("model", {})
    # Never key by a prompt, account, raw path, host name or GPU serial number.
    identity = [2, *[gpu.get(k) for k in ("name", "computeCapability", "driverVersion", "memoryTotalMiB")],
                rt.get("torch", {}).get("version"), rt.get("torch", {}).get("cudaVersion"),
                rt.get("comfyRevision"), rt.get("cliFlags"), r.get("platform", {}).get("machine"),
                model.get("id"), model.get("sizeBytes"), model.get("weightDtypes"), list(size), kind]
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()


def profile_file(storage, key):
    return Path(storage) / "paint-profiles" / (key + ".json")


def read_profile(storage, key):
    path = profile_file(storage, key)
    try:
        if path.stat().st_size > 4096:
            return {}
        value = json.loads(path.read_bytes())
        if isinstance(value, dict) and value.get("key") == key:
            return value
    except (OSError, ValueError):
        pass
    return {}


def save_profile(storage, key, **fields):
    path = profile_file(storage, key)
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
            file.write(json.dumps({**read_profile(storage, key), **fields, "key": key}, allow_nan=False).encode())
        try:
            os.replace(file.name, path)
        finally:
            Path(file.name).unlink(missing_ok=True)
        return True
    except (OSError, ValueError, TypeError):
        return False  # A read-only profile volume must not discard a completed image.


def can_preload(plan, warm):
    runtime = plan["resources"].get("runtime") or {}
    modes = ("auto", "maximum_performance")
    return (not plan["blockers"] and plan["mode"] in modes and runtime.get("mode", "auto") in modes
            and (plan["resources"].get("gpu") or {}).get("available") is True
            and (plan.get("prefer_vram") or warm)
            and not (runtime.get("memoryPolicy") or {}).get("cpuVae")
            and not set(runtime.get("cliFlags") or ()).intersection(("--novram", "--lowvram", "--cpu-vae")))


def plan_paint(plan, req, size, storage, warm=False):
    gpu = plan["resources"].get("gpu") or {}
    total, free = gpu.get("memoryTotalMiB"), gpu.get("memoryFreeMiB")
    key = fingerprint(plan, size, req.kind)
    history = read_profile(storage, key)
    mode = req.performance_mode
    reserve = plan.get("reserve_vram_gib", 0.5)
    peak = history.get("peakMiB")
    if total and type(peak) in (int, float) and 0 < peak <= total and total >= 30 * 1024:
        # Never lower the native reserve on the basis of a single sampled low peak.
        reserve = max(reserve, min(4, 2 + max(0, peak / total - .85) * 16))
    if mode in ("stability", "low_vram", "maximum_quality"):
        reserve = max(reserve, min(4, (total or 8192) / 1024 * .09))
    if mode == "custom":
        reserve = max(reserve, req.reserve_gib)
    reserve = round(reserve, 2)
    guard = math.ceil(reserve * 1024)
    pixels = size[0] * size[1]
    # Lower bound for admission, not a measured peak. Recheck actual model sizes
    # inside the ComfyUI process before moving any components.
    work = math.ceil(4096 + 4096 * pixels / 1024**2)
    weight = math.ceil((plan.get("model", {}).get("sizeBytes") or 0) / MIB)
    compatible = (plan.get("model", {}).get("id") == PAINTER and weight > 0 and total
                  and can_preload(plan, warm))
    allowed = (mode not in ("low_vram", "stability") and not history.get("oom") and
               not (mode in ("auto", "cost_efficient") and history.get("winner") == "native"))
    fit = bool(compatible and allowed and free and free >= work + guard and
               (total if warm else free) >= math.ceil(weight * 1.10) + work + guard)
    tier = ("unknown" if not total else "throughput" if total >= 75 * 1024 else
            "full_candidate" if total >= 40 * 1024 else "extended" if total >= 30 * 1024 else
            "high" if total >= 22 * 1024 else "balanced" if total >= 14 * 1024 else
            "low" if total >= 9 * 1024 else "ultra_low")
    # Don't reject a warm model because its own weights occupy the device.
    reuse = bool(warm and free is not None and free >= guard)
    return dict(key=key, mode=mode, tier=tier, reserveMiB=guard, workspaceMiB=work, preload=fit,
                serial=mode in ("stability", "maximum_quality", "low_vram") or bool(history.get("oom")),
                reusable=reuse, tuned=history.get("winner") in ("native", "resident"),
                retrySafe=bool(history.get("oom")), weightMiB=weight)


def record_result(storage, policy, peak_bytes, oom=False):
    key = policy["key"]
    fields = {}
    if type(peak_bytes) in (int, float) and peak_bytes > 0:
        fields["peakMiB"] = round(peak_bytes / MIB)
    if oom:
        fields.update(oom=True, winner="native")
    return save_profile(storage, key, **fields) if fields else False


def add_residency_nodes(graph, policy, ticket):
    """Only the verified Qwen loader layout is rewired. No sampler input changes."""
    if graph.get("1", {}).get("class_type") != "CheckpointLoaderSimple":
        return False
    source = {"model": ["1", 0], "clip": ["1", 1], "vae": ["1", 2]}
    if policy["preload"]:
        for node in graph.values():
            for edge in node["inputs"].values():
                if isinstance(edge, list) and edge[0] == "1":
                    edge[0] = "90"
        graph["90"] = {"class_type": "AICCPaintLoad", "inputs": {
            **source, "headroom_mib": policy["workspaceMiB"] + policy["reserveMiB"]}}
    # Only the report and save are unique. Do not invalidate upstream caches.
    graph["91"] = {"class_type": "AICCPaintReport", "inputs": {
        **source, "images": graph["7"]["inputs"]["images"], "ticket": ticket}}
    graph["7"]["inputs"]["images"] = ["91", 0]
    return True


def batch_allowed(policy, free, count):
    # Batch the decoder only. Keep one independent KSampler and seed per image.
    # Never aggregate different jobs or make a one-image request wait.
    if (count < 2 or policy["serial"] or policy["mode"] not in ("maximum_speed", "cost_efficient")
            or not policy["weightMiB"] or not free):
        return False
    required = policy["reserveMiB"] + 2 * policy["workspaceMiB"]
    if not policy["reusable"]:
        required += math.ceil(policy["weightMiB"] * 1.1)
    return free >= required


def pair_decode(graph, next_seed):
    sampler = graph["5"]
    graph["92"] = {**sampler, "inputs": {**sampler["inputs"], "seed": next_seed}}
    graph["93"] = {"class_type": "LatentBatch", "inputs": {"samples1": ["5", 0], "samples2": ["92", 0]}}
    graph["6"]["inputs"]["samples"] = ["93", 0]


def residency_from_history(outputs):
    report = outputs.get("91") if isinstance(outputs, dict) else None
    if not isinstance(report, dict):
        return {}
    total, loaded = report.get("aicc_total"), report.get("aicc_loaded")
    if not all(isinstance(a, list) and len(a) == 3 and all(type(n) is int for n in a) for a in (total, loaded)):
        return {}
    if not all(0 <= n <= t and 0 < t < 2**42 for n, t in zip(loaded, total)):
        return {}
    return {"residency": "full" if loaded == total else "partial",
            "loadedMiB": round(sum(loaded) / MIB), "offloadedMiB": round((sum(total) - sum(loaded)) / MIB),
            "componentMiB": [round(n / MIB) for n in loaded]}
