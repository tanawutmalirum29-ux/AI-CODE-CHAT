"""Resource probes and conservative, quality-preserving ComfyUI launch policy.

This module has no torch dependency in the Bridge process. The ComfyUI interpreter
records its own CUDA/torch capabilities at startup; live NVML/OS measurements are
refreshed before each job. Unknown measurements are None, never invented numbers.
"""
from __future__ import annotations

import argparse
import csv
import ctypes
import json
import math
import os
import platform
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

GIB = 1024 ** 3
MIB = 1024 ** 2
MALI_FREE_MIB = 34 * 1024  # llama.cpp fits all layers on the GPU after ComfyUI unloads.
MODES = ("auto", "maximum_compatibility", "balanced", "maximum_performance")
PROFILE_NAMES = ("experimental", "ultra_low_memory", "low_memory", "balanced_low_memory",
                 "balanced", "performance", "high_performance")


def _number(value):
    try:
        number = float(value)
        return number if math.isfinite(number) and number >= 0 else None
    except (TypeError, ValueError):
        return None


def _read_number(path: Path):
    try:
        return _number(path.read_text(encoding="utf-8").strip())
    except OSError:
        return None


def _cgroup_memory(root: Path = Path("/sys/fs/cgroup")) -> dict:
    """Read root AND this process's cgroup ancestors, including nested limits."""
    candidates = {root, root / "memory"}
    try:
        for line in Path("/proc/self/cgroup").read_text().splitlines():
            _hierarchy, controllers, relative = line.split(":", 2)
            if controllers in ("", "memory") or "memory" in controllers.split(","):
                base = root / ("memory" if controllers else "")
                current = base / relative.lstrip("/")
                if ".." not in Path(relative).parts:
                    while current.is_relative_to(base):
                        candidates.add(current)
                        if current == base:
                            break
                        current = current.parent
    except (OSError, ValueError):
        pass
    limits, free = [], []
    breakdown = {}
    for path in candidates:
        for limit_name, used_name in (("memory.max", "memory.current"),
                                     ("memory.limit_in_bytes", "memory.usage_in_bytes")):
            limit, used = _read_number(path / limit_name), _read_number(path / used_name)
            # v1 uses an enormous sentinel for unlimited memory.
            if limit is not None and 0 < limit < (1 << 60):
                limits.append(int(limit))
                if used is not None:
                    # A freshly hashed checkpoint can fill the page cache. Count
                    # clean inactive files, never dirty or in-flight writes, as
                    # reclaimable (cgroup v2 working set, bounded by host free RAM).
                    reclaim, detail = 0, {}
                    if used_name == "memory.current":
                        try:
                            rows = (path / "memory.stat").read_text().splitlines()
                            stats = {key:int(value) for key,value in (row.split() for row in rows)}
                            reclaim = max(0, stats["inactive_file"] - stats["file_dirty"] - stats["file_writeback"])
                            if "anon" in stats and "file" in stats:
                                # Report the same cgroup as the binding headroom, not host-wide cache.
                                detail = dict(anonBytes=stats["anon"], fileBytes=stats["file"],
                                                 inactiveCleanBytes=min(used, reclaim), chargedBytes=used)
                        except (KeyError, ValueError, OSError):
                            pass
                    headroom = max(0, int(limit - used + min(used, reclaim)))
                    if not free or headroom < min(free):
                        breakdown = detail
                    free.append(headroom)
    return {**breakdown, "limitBytes": min(limits) if limits else None,
            "availableBytes": min(free) if free else None}


def memory_info() -> dict:
    total = available = swap_total = swap_free = None
    try:
        import psutil
        mem, swap = psutil.virtual_memory(), psutil.swap_memory()
        total, available = int(mem.total), int(mem.available)
        swap_total, swap_free = int(swap.total), int(swap.free)
    except (ImportError, OSError):
        if os.name == "nt":
            class MemoryStatus(ctypes.Structure):
                _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong),
                            *[(name, ctypes.c_ulonglong) for name in
                              ("total", "available", "total_page", "available_page", "total_virtual", "available_virtual", "extended")]]
            status = MemoryStatus()
            status.length = ctypes.sizeof(status)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                total, available = int(status.total), int(status.available)
        else:
            try:
                fields = {}
                for line in Path("/proc/meminfo").read_text().splitlines():
                    name, raw = line.split(":", 1)
                    fields[name] = int(raw.strip().split()[0]) * 1024
                total, available = fields.get("MemTotal"), fields.get("MemAvailable")
                swap_total, swap_free = fields.get("SwapTotal"), fields.get("SwapFree")
            except (OSError, ValueError):
                pass
    cgroup = _cgroup_memory() if sys.platform.startswith("linux") else {}
    host_total = total
    if cgroup.get("limitBytes") is not None:
        total = min(total, cgroup["limitBytes"]) if total is not None else cgroup["limitBytes"]
    if cgroup.get("availableBytes") is not None:
        available = min(available, cgroup["availableBytes"]) if available is not None else cgroup["availableBytes"]
    if total is not None and available is not None:
        available = min(total, available)
    return {**{k: cgroup[k] for k in ("anonBytes", "fileBytes", "inactiveCleanBytes", "chargedBytes") if k in cgroup},
            "totalBytes": total, "availableBytes": available,
            "usedBytes": total - available if total is not None and available is not None else None,
            "hostTotalBytes": host_total, "cgroupLimitBytes": cgroup.get("limitBytes"),
            "swapTotalBytes": swap_total, "swapFreeBytes": swap_free}


def gpu_info(gpu_index: str | None = None) -> dict:
    index = str(gpu_index if gpu_index is not None else os.environ.get("GPU_INDEX", "0"))
    # Do not permit multiple devices here: the worker intentionally owns one GPU.
    if not re.fullmatch(r"(?:[0-9]+|GPU-[A-Za-z0-9-]+|MIG-[A-Za-z0-9/-]+)", index):
        return {"available": False, "errorCode": "invalid_gpu_index"}
    fields = ("name", "compute_cap", "memory.total", "memory.used", "memory.free", "driver_version",
              "utilization.gpu", "temperature.gpu")
    try:
        def query(selected):
            return subprocess.run(["nvidia-smi", "-i", index, "--query-gpu=" + ",".join(selected),
                                   "--format=csv,noheader,nounits"], capture_output=True, text=True,
                                  timeout=4, check=True)
        extended = ("power.draw", "power.limit", "pcie.link.gen.current", "pcie.link.width.current",
                    "pcie.link.gen.max", "pcie.link.width.max")
        try:
            result = query(fields + extended)
            if len(next(csv.reader(result.stdout.splitlines()))) == len(fields) + len(extended):
                fields += extended
        except subprocess.CalledProcessError:
            # Older drivers do not expose compute_cap; retain real VRAM readings.
            try:
                result = query(fields)
                if len(next(csv.reader(result.stdout.splitlines()))) == len(fields) - 1:
                    fields = tuple(field for field in fields if field != "compute_cap")
            except subprocess.CalledProcessError:
                fields = tuple(field for field in fields if field != "compute_cap")
                result = query(fields)
        parts = next(csv.reader(result.stdout.splitlines()))
        if len(parts) != len(fields):
            raise ValueError("unsupported nvidia-smi query")
        values = dict(zip(fields, (x.strip() for x in parts)))
        parts = [values.get(field, "") for field in ("name", "compute_cap", "memory.total", "memory.used", "memory.free",
                                                    "driver_version", "utilization.gpu", "temperature.gpu")]
        cap = _number(parts[1])
        architecture = None
        if cap is not None:
            architecture = ("Blackwell or newer" if cap >= 10 else "Hopper" if cap >= 9 else
                            "Ada" if cap >= 8.9 else "Ampere" if cap >= 8 else "Turing" if cap >= 7.5 else
                            "Volta" if cap >= 7 else "Pascal" if cap >= 6 else "older CUDA architecture")
        return {"available": True, "name": parts[0][:120], "computeCapability": parts[1][:16],
                "architecture": architecture, "memoryTotalMiB": _number(parts[2]),
                "memoryUsedMiB": _number(parts[3]), "memoryFreeMiB": _number(parts[4]),
                "driverVersion": parts[5][:32], "utilizationPercent": _number(parts[6]),
                "temperatureC": _number(parts[7]),
                **{k: _number(values.get(v)) for k, v in zip(
                    ("powerW", "powerLimitW", "pcieGeneration", "pcieWidth", "pcieMaxGeneration", "pcieMaxWidth"), extended)},
                "fp16Hardware": cap >= 5.3 if cap is not None else None,
                "bf16Hardware": cap >= 8 if cap is not None else None,
                "fp8Hardware": cap >= 8.9 if cap is not None else None,
                "capabilityNote": "hardware capability; actual kernels/model dtype still require the installed torch/ComfyUI"}
    except Exception as exc:
        return {"available": False, "errorCode": type(exc).__name__}


def _safe_runtime(path: Path) -> dict:
    try:
        if path.stat().st_size > 256 * 1024:
            return {}
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return {}
        # Never return arbitrary environment/config content through diagnostics.
        keys = ("profile", "mode", "cliFlags", "supportedFlags", "torch", "generatedAt", "warnings", "model", "memoryPolicy", "storageProbe", "comfyRevision")
        return {key: raw[key] for key in keys if key in raw}
    except (OSError, ValueError):
        return {}


def collect_resources(storage_path=None, gpu_index=None, runtime_file=None) -> dict:
    storage = Path(storage_path or os.environ.get("STORAGE_PATH", str(Path.home() / ".ai-code-chat-worker")))
    disk_path = storage
    while not disk_path.exists() and disk_path != disk_path.parent:
        disk_path = disk_path.parent
    try:
        disk = shutil.disk_usage(disk_path)
        disk_info = {"totalBytes": disk.total, "usedBytes": disk.used, "freeBytes": disk.free,
                     "medium": None}  # Filesystem free space is known; SSD/NVMe cannot be assumed.
    except OSError:
        disk_info = {"totalBytes": None, "usedBytes": None, "freeBytes": None, "medium": None}
    try:
        usable_cores = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        usable_cores = os.cpu_count()
    physical_cores = None
    ticks = {}
    try:
        import psutil
        physical_cores = psutil.cpu_count(logical=False)
        times = psutil.cpu_times()
        ticks = {"totalTicks": sum(times) - getattr(times, "guest", 0) - getattr(times, "guest_nice", 0),
                 "idleTicks": times.idle + getattr(times, "iowait", 0)}
    except (ImportError, OSError, AttributeError):
        if sys.platform.startswith("linux"):
            try:
                with open("/proc/stat") as file:
                    counters = list(map(int, file.readline().split()[1:9]))
                ticks = {"totalTicks": sum(counters), "idleTicks": counters[3] + counters[4]}
            except (OSError, ValueError, IndexError):
                pass
    cpu_name = platform.processor()
    if not cpu_name and sys.platform.startswith("linux"):
        try:
            cpu_name = next((line.split(":", 1)[1].strip() for line in Path("/proc/cpuinfo").read_text().splitlines()
                             if line.startswith("model name")), "")
        except OSError:
            pass
    runtime = _safe_runtime(Path(runtime_file or os.environ.get("GPU_RUNTIME_PROFILE", str(storage / "runpod" / "resource-profile.json"))))
    return {"sampledAt": time.time(), "gpu": gpu_info(gpu_index), "ram": memory_info(), "disk": disk_info,
            "cpu": {**ticks, "name": cpu_name[:160] or None, "logicalCores": os.cpu_count(), "physicalCores": physical_cores, "usableCores": usable_cores},
            "platform": {"system": platform.system(), "release": platform.release(), "machine": platform.machine()},
            "runtime": runtime}


def model_resource_info(spec, model_roots=None) -> dict:
    mid = getattr(spec, "id", None)
    name = getattr(spec, "checkpoint", "")
    roots = model_roots or [Path(os.environ.get("MODEL_DIR", "/workspace/models")) / "checkpoints",
                            Path(os.environ.get("COMFYUI_PATH", "/workspace/ComfyUI")) / "models" / "checkpoints"]
    result = {"id": mid, "family": getattr(spec, "family", None), "format": Path(name).suffix.lstrip(".") or None,
              "sizeBytes": None, "weightDtypes": [], "found": False}
    if __package__:
        from .movie_workflows import TIWA, EDIT, WEHA, LOW, ENCODER, VAE
    else:
        from movie_workflows import TIWA, EDIT, WEHA, LOW, ENCODER, VAE
    if mid in (TIWA, EDIT):
        from types import SimpleNamespace
        parts = [model_resource_info(SimpleNamespace(checkpoint=f), [Path(root).parent / folder for root in roots])
                 for folder, f in (("diffusion_models", name), ("text_encoders", ENCODER), ("vae", VAE))]
        result.update(found=all(c["found"] for c in parts), sizeBytes=sum(c["sizeBytes"] or 0 for c in parts),
                      weightDtypes=sorted({t for c in parts for t in c["weightDtypes"]}))
        return result
    if getattr(spec, "diffusion_model", None):
        from types import SimpleNamespace
        components = []
        # LTX audio and video VAEs are part of a single checkpoint. Count
        # it once, and include the separate sampler LoRA in the admission.
        from workflows import SULPHUR_ID, SULPHUR_LORA
        files = ([("checkpoints", spec.diffusion_model), ("text_encoders", spec.text_encoder),
                  ("loras", SULPHUR_LORA)] if mid == SULPHUR_ID else
                 [("diffusion_models", spec.diffusion_model), ("text_encoders", spec.text_encoder),
                  ("vae", spec.vae)])
        if mid == WEHA:
            files.append(("diffusion_models", LOW))
        for directory, filename in files:
            parts = [Path(root).parent / directory for root in roots]
            components.append(model_resource_info(SimpleNamespace(checkpoint=filename), parts))
        result.update(family="video", found=all(c["found"] for c in components),
                      samplerBytes=(components[0]["sizeBytes"] or 0) + (
                          (components[2]["sizeBytes"] or 0) if mid == SULPHUR_ID else 0),
                      sizeBytes=sum(c["sizeBytes"] or 0 for c in components) or None,
                      weightDtypes=sorted({t for c in components for t in c["weightDtypes"]}))
        return result
    if not name or ".." in Path(name).parts or Path(name).is_absolute() or "\\" in name or ":" in name:
        return result
    direct = None
    if os.environ.get("AICC_COMFY_MODEL_PATHS"):
        import storage as model_store
        if name == model_store.http.CHECKPOINT:
            direct = model_store.model_path(Path(os.environ["AICC_LOCAL_ROOT"]), model_store.http.image_asset())
    for root in roots:
        root = Path(root).resolve()
        # Only a catalogued alias bound to this live mount can leave the model root.
        path = direct or (root / name).resolve()
        if (not direct and not path.is_relative_to(root)) or not path.is_file():
            continue
        try:
            result.update(found=True, sizeBytes=path.stat().st_size)
            if path.suffix == ".safetensors":
                with path.open("rb") as file:
                    size = struct.unpack("<Q", file.read(8))[0]
                    if 0 < size <= 8 * MIB and size < result["sizeBytes"]:
                        header = json.loads(file.read(size))
                        if isinstance(header, dict):
                            result["weightDtypes"] = sorted({str(v.get("dtype"))[:24] for k, v in header.items()
                                                              if k != "__metadata__" and isinstance(v, dict) and v.get("dtype")})[:16]
            return result
        except (OSError, ValueError, struct.error):
            return result
    return result


def image_admission_mib(total):
    """Minimum free space to start ComfyUI. Partial loading depends on RAM."""
    return min(12000, max(3072, math.floor((total or 16384) * .75)))


def select_profile(resources: dict, model: dict | None = None, mode: str = "auto", oom_retry: int = 0) -> dict:
    if mode not in MODES:
        raise ValueError("unsupported memory management mode")
    gpu, ram, disk = (resources.get(k) or {} for k in ("gpu", "ram", "disk"))
    total = _number(gpu.get("memoryTotalMiB"))
    free = _number(gpu.get("memoryFreeMiB"))
    total_gib = total / 1024 if total is not None else None
    free_gib = free / 1024 if free is not None else None
    # Capacity tier uses physical memory; pressure can only move down a tier.
    # A few hundred MiB for the desktop/driver must not turn a 16GB card into 12GB.
    effective = min(total_gib, free_gib + 0.75) if total_gib is not None and free_gib is not None else total_gib
    if effective is None or effective < 6:
        tier = 0
    elif effective < 10:
        tier = 1
    elif effective < 14:
        tier = 2
    elif effective < 22:
        tier = 3
    elif effective < 30:
        tier = 4
    elif effective < 90:
        tier = 5
    else:
        tier = 6
    ram_available = _number(ram.get("availableBytes"))
    ram_total = _number(ram.get("totalBytes"))
    ram_reserve = max(2 * GIB, min(8 * GIB, (ram_total or 32 * GIB) * 0.10))
    # Keep ComfyUI's native GPU placement and partial loading. An AIO file
    # includes stages that do not all need to fit in VRAM at once. In
    # particular 24 GB cards can report 24467 MiB (23.89 GiB).
    prefer_vram = (mode in ("auto", "maximum_performance") and not oom_retry
                   and gpu.get("available") is True and free is not None
                   and tier >= (3 if mode == "maximum_performance" else 4))
    reserve = 0.5 if prefer_vram else min(4.0, max(0.5, (total_gib or 8) * 0.06))
    if (total_gib or 0) >= 30:
        reserve = min(4.0, max(2.0, total_gib / 16))
    if (effective or 0) >= 75:
        tier = 6
    warnings, blockers = [], []
    if not gpu.get("available"):
        warnings.append("gpu_probe_unavailable")
    if ram_available is not None and ram_available < ram_reserve:
        blockers.append("system_ram_pressure")
    if _number(disk.get("freeBytes")) is not None and disk["freeBytes"] < GIB:
        blockers.append("disk_space_low")
    model_bytes = _number((model or {}).get("sizeBytes"))
    if model_bytes is not None and effective is not None and model_bytes / GIB > max(0, effective - reserve):
        warnings.append("model_offload_expected")
        # Advisory only: file size is not the runtime working set (mmap, AIO components).
        if ram_available is not None and model_bytes > ram_available + max(0, (free_gib or 0) - reserve) * GIB - ram_reserve:
            warnings.append("model_may_exceed_combined_memory")
    if tier == 0:
        warnings.append("experimental_hardware_no_compatibility_guarantee")
    if mode == "maximum_compatibility":
        tier = min(tier, 1)
    if oom_retry:
        tier = max(0, tier - min(2, oom_retry))
        warnings.append("oom_recovery_requires_settled_prompt")
    runtime = resources.get("runtime") or {}
    profile = PROFILE_NAMES[tier]
    return {"profile": profile, "mode": mode, "prefer_vram": prefer_vram, "reserve_vram_gib": round(reserve, 2),
            "ram_reserve_bytes": int(ram_reserve), "effective_vram_gib": round(effective, 2) if effective is not None else None,
            "warnings": warnings, "blockers": blockers, "model": model or {},
            "active_profile": runtime.get("profile"), "active_mode": runtime.get("mode"),
            "restart_required": bool(runtime.get("mode") and mode != runtime["mode"]),
            "recommended_cli_flags": [], "quality_changes": False, "vae_tiling": False,
            "offload_count": None}


def startup_probe(kind, key, run):
    """Reuse immutable probes within this one locked installation only.

    Free memory, live hardware identity and the status of running services
    must always be sampled afresh.
    """
    session = os.getenv("AICC_RUN_ID")
    if not session or not os.getenv("AICC_LOCAL_ROOT"):
        return run()
    path = Path(os.environ["AICC_LOCAL_ROOT"]) / "runpod" / ("startup-" + kind + ".json")
    identity = [session, key, os.getenv("CUDA_VISIBLE_DEVICES"), os.getenv("LD_LIBRARY_PATH")]
    try:
        saved = json.loads(path.read_text())
        if saved["identity"] == identity:
            return saved["value"]
    except (OSError, KeyError, TypeError, ValueError):
        pass
    value = run()
    if isinstance(value, dict) and value.get("cudaKernelReady") is False:
        return value
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as f:
            json.dump(dict(identity=identity, value=value), f)
        os.replace(f.name, path)
    except OSError:
        pass
    return value


def startup_torch(python, index):
    key = [str(python), str(index), Path(python).lstat().st_ctime_ns]
    return startup_probe("torch", key, lambda: probe_torch(python, index))


def startup_flags(python, comfy_path):
    key = [str(python), str(comfy_path), (comfy_path / "main.py").stat().st_mtime_ns]
    return set(startup_probe("parser", key, lambda: sorted(probe_comfy_flags(python, comfy_path))))


def probe_comfy_flags(python: str, comfy_path: Path) -> set[str]:
    """Use this installed revision's parser, not a hard-coded version table."""
    result = subprocess.run([str(python), str(Path(comfy_path) / "main.py"), "--help"],
                            cwd=str(comfy_path), capture_output=True, text=True, timeout=45)
    if result.returncode != 0:
        raise RuntimeError("ComfyUI --help failed; repair its environment before starting the worker")
    flags = set(re.findall(r"(?<![\w-])--[a-zA-Z][a-zA-Z0-9_-]*", result.stdout))
    if not {"--listen", "--port", "--output-directory"}.issubset(flags):
        raise RuntimeError("ComfyUI did not advertise required safe-launch arguments")
    return flags


def managed_placement(plan, profile, gpu, warm=None):
    """Separate Comfy process settings from per-job VRAM admission.

    A tested Duo child can yield the GPU later. Avoid permanently routing
    text encoding to CPU based on the small remainder at Comfy startup.
    Never credit its memory to a live job or another tenant.
    """
    if (profile not in ("duo", "image", "video", "sulphur") or plan["blockers"]
            or plan["mode"] not in ("auto", "maximum_performance") or not gpu.get("available")):
        return
    free = gpu.get("memoryFreeMiB") or 0
    total = gpu.get("memoryTotalMiB") or 0
    if profile == "duo" and warm and free >= 8192 and total >= 45000:
        # Only used to choose startup flags. The bridge checks actual free
        # memory once the old PID has exited, and again in the workflow.
        plan["prefer_vram"] = True
        plan["deferPlacement"] = True
    if (plan["prefer_vram"] and total >= 40 * 1024 and
            (free >= 40 * 1024 or plan.get("deferPlacement"))):
        # The dynamic patcher in v0.49.3 ignores the requested load budget.
        # NORMAL_VRAM still permits native partial loads and explicit /free.
        plan["managedPreload"] = True


def launch_flags(plan: dict, supported: set[str], *, cpu_vae=False, torch_info=None) -> tuple[list[str], list[str]]:
    """Never quantize, disable smart memory, force disk offload, or combine memory groups."""
    args, warnings = [], list(plan["warnings"])
    low = PROFILE_NAMES.index(plan["profile"]) <= 3 and not plan.get("prefer_vram")
    compatibility = plan["mode"] == "maximum_compatibility"
    dynamic = "--disable-dynamic-vram" in supported
    # A parser flag cannot prove DynamicVRAM is enabled for this GPU/torch build.
    # lowvram is a documented no-op when dynamic memory is active and a useful
    # fallback when it is unavailable. Never force it on a high-resource tier.
    if compatibility or low:
        wanted = "--novram" if compatibility or (plan["profile"] == "experimental" and not dynamic) else "--lowvram"
        if wanted and wanted in supported:
            if compatibility and dynamic:
                args.append("--disable-dynamic-vram")
            args.append(wanted)
        elif wanted:
            warnings.append("installed_comfy_missing_memory_flag")
    elif dynamic and plan.get("managedPreload") and not cpu_vae:
        args.append("--disable-dynamic-vram")
    if "--reserve-vram" in supported:
        args.extend(["--reserve-vram", str(plan["reserve_vram_gib"])])
    if "--disable-fast-disk" in supported:
        args.append("--disable-fast-disk")
    # Let installed ComfyUI select its compatible attention kernel. No Sage/FP8 forcing.
    if low and "--cache-ram" in supported:
        args.extend(["--cache-ram", str(round(plan["ram_reserve_bytes"] / GIB, 2))])
    if cpu_vae:
        if "--cpu-vae" not in supported:
            raise RuntimeError("installed ComfyUI does not support --cpu-vae")
        args.append("--cpu-vae")
    # Safetensors already uses mmap by default. Do not enable torch-file mmap blindly:
    # old checkpoint serialization and some installed torch versions cannot use it.
    if "--disable-pinned-memory" in supported and ("system_ram_pressure" in plan["blockers"]):
        args.append("--disable-pinned-memory")
    if "--disable-auto-launch" in supported:
        args.append("--disable-auto-launch")
    if "--disable-partner-nodes" in supported:
        args.append("--disable-partner-nodes")
    return args, warnings


def probe_torch(python: str, gpu_index: str = "0") -> dict:
    code = """import json,torch
data={'version':str(torch.__version__),'cudaVersion':torch.version.cuda,
'cudaAvailable':torch.cuda.is_available(),'cudaKernelReady':False,
'fp8StorageAvailable':hasattr(torch,'float8_e4m3fn'),'sdpaAvailable':hasattr(torch.nn.functional,'scaled_dot_product_attention')}
try:
    if data['cudaAvailable']:
        data['computeCapability']=list(torch.cuda.get_device_capability(0))
        data['compiledArchitectures']=torch.cuda.get_arch_list()
        data['bf16Supported']=bool(torch.cuda.is_bf16_supported())
        sample=torch.ones(8,device='cuda')
        result=(sample+sample).sum().item()
        q=torch.ones((1,1,16,64),device='cuda',dtype=torch.float16)
        attn=torch.nn.functional.scaled_dot_product_attention(q,q,q)
        data['sdpaReady']=bool(torch.isfinite(attn).all().item() and torch.allclose(q,attn,atol=.01))
        torch.cuda.synchronize()
        data['cudaKernelReady']=result==16 and data['sdpaReady']
        # Short, isolated preflight. Never patch attention or change model precision.
        import importlib.util
        data['xformersInstalled']=importlib.util.find_spec('xformers') is not None
        data['quantizedEngines']=list(torch.backends.quantized.supported_engines)
        data['flashSDPABuilt']=bool(getattr(torch.backends.cuda,'is_flash_attention_available',lambda:False)())
        data['cudaGraphsAPI']=hasattr(torch.cuda,'CUDAGraph')
        data['torchCompileAPI']=hasattr(torch,'compile')
        for name in ('float16','bfloat16','float8_e4m3fn'):
            try:
                dtype=getattr(torch,name)
                a=torch.ones((128,128),device='cuda',dtype=dtype)
                data[name+'Matmul']=bool(((a@a).float()==128).all().item())
            except Exception:
                data[name+'Matmul']=False
        try:
            # Effective copy speed, including both read and write on device.
            import time
            n=32*1024**2
            a=torch.zeros(n,device='cuda',dtype=torch.uint8)
            b=torch.empty_like(a)
            host=torch.empty_like(a,device='cpu',pin_memory=True)
            for name,dst,src,scale in [('deviceCopyGBps',b,a,2),('h2dGBps',a,host,1),('d2hGBps',host,b,1)]:
                dst.copy_(src,non_blocking=True)
                torch.cuda.synchronize()
                start=time.perf_counter()
                for i in range(4): dst.copy_(src,non_blocking=True)
                torch.cuda.synchronize()
                data[name]=round(n*4*scale/(time.perf_counter()-start)/1e9,3)
        except Exception:
            data['copyProbeIncomplete']=True
except Exception as exc:
    message=str(exc).lower()
    data['errorCode']='unsupported_gpu_architecture' if any(x in message for x in ('no kernel image','invalid device function','not compatible')) else type(exc).__name__
print(json.dumps(data))
"""
    env = {**os.environ, "CUDA_VISIBLE_DEVICES": str(gpu_index)}
    try:
        result = subprocess.run([str(python), "-c", code], env=env, capture_output=True, text=True, timeout=40, check=True)
        data = json.loads(result.stdout.strip().splitlines()[-1])
        return data if isinstance(data, dict) else {"cudaAvailable": False, "errorCode": "invalid_torch_probe"}
    except Exception as exc:
        return {"cudaAvailable": False, "errorCode": type(exc).__name__}


def media_plan(plan, width, height, frames=1, outputs=1):
    """Account for decoded frames without assuming all weights must fit on GPU."""
    from errors import BridgeError
    sample = plan.get("resources", {})
    ram = _number(sample.get("ram", {}).get("availableBytes"))
    disk = _number(sample.get("disk", {}).get("freeBytes"))
    vram = _number(sample.get("gpu", {}).get("memoryFreeMiB"))
    decoded = width * height * frames * 3  # packed RGB, lower bound
    blockers = plan.get("blockers", [])
    if "system_ram_pressure" in blockers or (ram is not None and ram < decoded + plan.get("ram_reserve_bytes", 0)):
        raise BridgeError(507, "system_ram_oom", "RAM ไม่พอสำหรับเฟรมและพื้นที่สำรอง")
    # Image outputs are produced serially. Video is encoded before saving.
    if "disk_space_low" in blockers or (disk is not None and disk < width * height * outputs * 3):
        raise BridgeError(507, "disk_full", "พื้นที่เก็บผลลัพธ์ไม่พอ")
    return {"decoded_bytes": decoded, "free_vram_mib": vram,
            "release_cache": vram is not None and vram * MIB < decoded + plan.get("reserve_vram_gib", 0) * GIB}


class ResourceManager:
    def __init__(self, storage_path=None, model_roots=None, mode="auto"):
        self.storage_path = storage_path
        self.model_roots = model_roots
        self.mode = mode
        self.peak_vram_bytes = None
        self.peak_ram_bytes = None

    def sample(self):
        return collect_resources(self.storage_path)

    def plan(self, spec=None, mode=None, oom_retry=0):
        resources = self.sample()
        model = model_resource_info(spec, self.model_roots) if spec is not None else {}
        result = select_profile(resources, model, mode or self.mode, oom_retry)
        return {**result, "resources": resources}

    def observe(self):
        snapshot = self.sample()
        gpu_used = _number(snapshot.get("gpu", {}).get("memoryUsedMiB"))
        ram_used = _number(snapshot.get("ram", {}).get("usedBytes"))
        if gpu_used is not None:
            self.peak_vram_bytes = max(self.peak_vram_bytes or 0, int(gpu_used * MIB))
        if ram_used is not None:
            self.peak_ram_bytes = max(self.peak_ram_bytes or 0, int(ram_used))
        return {"peakVramBytes": self.peak_vram_bytes, "peakRamBytes": self.peak_ram_bytes,
                "measurement": "sampled whole-device/system usage, includes other programs", "resources": snapshot}


def write_launch_plan(args):
    from models_config import load_models
    storage = Path(args.storage)
    storage.mkdir(parents=True, exist_ok=True)
    default, models = load_models(Path(args.models_config))
    roots = [Path(args.model_dir) / "checkpoints", Path(args.comfy_path) / "models" / "checkpoints"]
    resources = collect_resources(storage, args.gpu_index)
    if not models:
        from video_models import load_video_models
        spec = next(v for v in load_video_models(Path(args.models_config)).values() if v.enabled)
    else:
        spec = models[default]
    model = model_resource_info(spec, roots)
    plan = select_profile(resources, model, args.mode)
    profile = os.getenv("AICC_PROFILE")
    if os.getenv("AICC_PAINT_NODES", "1") == "1":
        from mali_config import warm_server
        warm = warm_server(os.getenv("AICC_LOCAL_ROOT") or storage) if profile == "duo" else None
        managed_placement(plan, profile, resources["gpu"], warm)
    supported = startup_flags(args.python, Path(args.comfy_path))
    torch_info = startup_torch(args.python, args.gpu_index)
    if not torch_info.get("cudaAvailable"):
        raise RuntimeError("CUDA PyTorch is unavailable in the ComfyUI environment")
    if not torch_info.get("cudaKernelReady"):
        raise RuntimeError("CUDA kernel preflight failed: " + str(torch_info.get("errorCode") or "kernel_unavailable"))
    if plan["blockers"]:
        raise RuntimeError("Insufficient resources: " + ", ".join(plan["blockers"]))
    flags, warnings = launch_flags(plan, supported, cpu_vae=args.cpu_vae, torch_info=torch_info)
    # A small probe on the actual storage path, never touch a checkpoint.
    storage_speed = {}
    try:
        payload = os.urandom(4 * MIB)
        with tempfile.TemporaryFile(dir=storage) as probe:
            started = time.perf_counter()
            probe.write(payload)
            probe.flush()
            os.fsync(probe.fileno())
            storage_speed["syncWriteMiBs"] = round(4 / max(1e-9, time.perf_counter() - started), 2)
            probe.seek(0)
            started = time.perf_counter()
            if probe.read() == payload:
                storage_speed["warmReadMiBs"] = round(4 / max(1e-9, time.perf_counter() - started), 2)
    except OSError:
        warnings.append("storage_probe_unavailable")
    value = {"profile": plan["profile"], "storageProbe": storage_speed, "mode": args.mode, "cliFlags": flags,
             "supportedFlags": sorted(supported), "torch": torch_info,
             "generatedAt": time.time(), "model": model, "warnings": warnings,
             "memoryPolicy": {"qualityChanges": False, "offload": "native ComfyUI", "diskOffloadForced": False,
                              "deferPlacement": bool(plan.get("deferPlacement")),
                              "preferVram": plan["prefer_vram"], "launchFreeMiB": resources["gpu"].get("memoryFreeMiB"),
                              "vaeTiling": "explicit job opt-in only", "cpuVae": args.cpu_vae,
                              "ramReserveBytes": plan["ram_reserve_bytes"], "reserveVramGiB": plan["reserve_vram_gib"]}}
    try:
        revision = (storage / "runpod" / "comfyui-commit.txt").read_text().strip()
        if re.fullmatch(r"[a-f0-9]{40}", revision):
            value["comfyRevision"] = revision
    except OSError:
        pass
    target = Path(args.output)
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_suffix(".tmp")
    temp.write_text(json.dumps(value, indent=2), encoding="utf-8")
    temp.replace(target)
    try:
        target.chmod(0o600)
    except OSError:
        pass
    return value


def main():
    parser = argparse.ArgumentParser(description="Inspect installed ComfyUI and prepare safe adaptive launch flags")
    parser.add_argument("--storage", required=True)
    parser.add_argument("--comfy-path", required=True)
    parser.add_argument("--python", required=True)
    parser.add_argument("--models-config", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--mode", choices=MODES, default="auto")
    parser.add_argument("--gpu-index", default="0")
    parser.add_argument("--output", required=True)
    parser.add_argument("--cpu-vae", action="store_true")
    args = parser.parse_args()
    try:
        value = write_launch_plan(args)
        print(json.dumps({"profile": value["profile"], "mode": value["mode"], "flags": value["cliFlags"],
                          "warnings": value["warnings"]}, ensure_ascii=False))
    except Exception as exc:
        # Never include subprocess output/environment: torch/custom-node logs may contain secrets.
        print("Resource preflight failed: " + str(exc)[:300], file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
