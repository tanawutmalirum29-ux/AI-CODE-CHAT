"""Allow-listed, best-effort RunPod diagnostics. No request bodies or image bytes are collected."""
from __future__ import annotations

import asyncio
import importlib.metadata
import os
import platform
import shutil
import subprocess
import threading
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

from resource_manager import collect_resources, gpu_info, model_resource_info, select_profile

REQUIRED_NODES = (
    "CheckpointLoaderSimple", "CLIPSetLastLayer", "CLIPTextEncode", "EmptyLatentImage",
    "LoadImage", "LoadImageMask", "SetLatentNoiseMask", "VAEEncode", "KSampler",
    "VAEDecode", "PreviewImage",
)


def _redact(text: str, secrets: tuple[str, ...]) -> str:
    out = str(text or "")
    for secret in sorted((x for x in secrets if x), key=len, reverse=True):
        out = out.replace(secret, "[REDACTED]")
    import re
    out = re.sub(r"\bAuthorization\s*[:=]\s*(?:\"[^\"]*\"|\'[^\']*\'|[^,\r\n]+)", "Authorization: [REDACTED]", out, flags=re.I)
    out = re.sub(r"\bBearer\s+\S+", "Bearer [REDACTED]", out, flags=re.I)
    out = re.sub(r"(?i)(https?://[^\s?#]+)\?[^\s#]*", r"\1?[REDACTED]", out)
    out = re.sub(r"(?i)(https?://)[^/@\s:]+:[^/@\s]+@", r"\1[REDACTED]@", out)
    out = re.sub(r"\b(?:sk-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|rpa_[A-Za-z0-9_-]{8,}|kob_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,})\b", "[REDACTED]", out, flags=re.I)
    out = re.sub(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b", "[REDACTED]", out)
    if re.search(r'''(?i)(?:\\)?["']?(?:prompt|negative_prompt|messages|content|image|mask|request_body)(?:\\)?["']?(?:\\)?\s*[:=]''', out):
        return "[line omitted: possible private payload]"
    return out[:1000]


def _package_version(name: str) -> str | None:
    try:
        return importlib.metadata.version(name)
    except importlib.metadata.PackageNotFoundError:
        return None


def _gpu_info() -> dict:
    return gpu_info()


def _safe_resource_values(value, secrets):
    if isinstance(value, str):
        return _redact(value, secrets)
    if isinstance(value, dict):
        return {str(key)[:80]: _safe_resource_values(item, secrets) for key, item in list(value.items())[:100]}
    if isinstance(value, list):
        return [_safe_resource_values(item, secrets) for item in value[:150]]
    return value if value is None or isinstance(value, (int, float, bool)) else None


def _directory_size(path: Path, timeout: float = 3.0) -> int | None:
    if not path.exists():
        return 0
    try:
        r = subprocess.run(["du", "-sb", str(path)], capture_output=True, text=True, timeout=timeout, check=True)
        return max(0, int(r.stdout.split()[0]))
    except Exception:
        total = 0
        try:
            for root, _dirs, files in os.walk(path):
                for filename in files:
                    try:
                        total += (Path(root) / filename).stat().st_size
                    except OSError:
                        pass
        except OSError:
            return None
        return total


def _tail_logs(log_dir: Path, secrets: tuple[str, ...]) -> dict[str, str]:
    out: dict[str, str] = {}
    for key in ("start", "vllm", "comfyui", "bridge", "gateway"):
        path = log_dir / f"{key}.log"
        try:
            with path.open("r", encoding="utf-8", errors="replace") as handle:
                lines = list(__import__("collections").deque(handle, maxlen=200))
            out[key] = "\n".join(_redact(line.rstrip("\r\n"), secrets) for line in lines)[-20_000:]
        except OSError:
            out[key] = "(ไม่มีไฟล์ log)"
    return out


def _safe_system_stats(value, secrets: tuple[str, ...] = ()) -> dict | None:
    if not isinstance(value, dict):
        return None
    system = value.get("system") if isinstance(value.get("system"), dict) else {}
    keep_system = ("os", "python_version", "embedded_python", "pytorch_version")
    keep_device = ("name", "type", "index", "vram_total", "vram_free", "torch_vram_total", "torch_vram_free")
    safe_system = {k: (_redact(system[k], secrets) if isinstance(system[k], str) else system[k])
                   for k in keep_system if isinstance(system.get(k), (str, int, float, bool))}
    safe_devices = []
    for dev in value.get("devices", []) if isinstance(value.get("devices"), list) else []:
        if isinstance(dev, dict):
            safe_devices.append({k: (_redact(dev[k], secrets) if isinstance(dev[k], str) else dev[k])
                                 for k in keep_device if isinstance(dev.get(k), (str, int, float, bool))})
    return {"system": safe_system, "devices": safe_devices[:8]}


class DiagnosticsState:
    def __init__(self, limit: int = 100, secrets: tuple[str, ...] = ()):
        self._errors = deque(maxlen=limit)
        self._timings = deque(maxlen=100)
        self._lock = threading.Lock()
        self._secrets = tuple(x for x in secrets if isinstance(x, str) and x)

    def set_secrets(self, secrets: tuple[str, ...]) -> None:
        # Update only in-memory redaction values; never persist credentials.
        self._secrets = tuple(x for x in secrets if isinstance(x, str) and x)

    def error(self, code: str, kind: str, message: str = "", duration_ms: int = 0, secret: str = "") -> None:
        secrets = (*self._secrets, secret)
        item = {"code": _redact(code, secrets), "at": datetime.now(timezone.utc).isoformat(),
                "kind": _redact(kind, secrets)[:32], "durationMs": max(0, int(duration_ms)),
                "comfyuiRejected": code == "comfyui_rejected", "message": _redact(message, secrets)[:500]}
        with self._lock:
            self._errors.append(item)

    def timing(self, kind: str, duration_ms: int, status: int) -> None:
        with self._lock:
            self._timings.append({"kind": kind[:24], "durationMs": max(0, int(duration_ms)), "status": int(status)})

    def snapshot(self) -> tuple[list[dict], list[dict]]:
        with self._lock:
            errors = [{**item, "code": _redact(item.get("code", ""), self._secrets),
                       "kind": _redact(item.get("kind", ""), self._secrets),
                       "message": _redact(item.get("message", ""), self._secrets)} for item in self._errors]
            return errors, list(self._timings)


async def collect_bridge_diagnostics(settings, comfy, service, state: DiagnosticsState | None = None) -> dict:
    secrets = tuple(x for key, x in os.environ.items() if x and any(k in key.upper() for k in ("KEY", "SECRET", "TOKEN", "PASSWORD", "CREDENTIAL"))) + (settings.api_key,)
    if state:
        state.set_secrets(secrets)
    workspace = Path(os.environ.get("STORAGE_PATH", "/workspace"))
    model_dir = Path(os.environ.get("MODEL_DIR", str(workspace / "models")))
    comfy_path = Path(os.environ.get("COMFYUI_PATH", str(workspace / "ComfyUI")))
    commit = ""
    # setup.sh records the installed ComfyUI revision under /workspace/runpod.
    for commit_path in (workspace / "runpod" / "comfyui-commit.txt", comfy_path / "comfyui-commit.txt"):
        try:
            commit = commit_path.read_text(encoding="utf-8").strip()[:80]
            if commit:
                break
        except OSError:
            continue

    gpu = await asyncio.to_thread(_gpu_info)
    for key in ("name", "computeCapability", "driverVersion"):
        if isinstance(gpu.get(key), str):
            gpu[key] = _redact(gpu[key], secrets)
    resources = await asyncio.to_thread(collect_resources, workspace)
    resources["gpu"] = gpu
    active_model_id = getattr(comfy, "_active_model_id", None)
    spec = service.models.get(active_model_id) or service.models.get(getattr(service, "default_model", ""))
    model = await asyncio.to_thread(model_resource_info, spec, [model_dir / "checkpoints", comfy_path / "models" / "checkpoints"]) if spec else {}
    mode = os.environ.get("BRIDGE_MEMORY_MODE", "auto")
    adaptive = select_profile(resources, model, mode if mode in {"auto", "maximum_compatibility", "balanced", "maximum_performance"} else "auto")
    adaptive["selectedModel"] = active_model_id
    adaptive["loadedModel"] = getattr(comfy, "_loaded_model_id", None)
    try:
        disk = shutil.disk_usage(workspace)
        disk_info = {"workspaceUsedBytes": disk.used, "workspaceFreeBytes": disk.free, "workspaceTotalBytes": disk.total,
                     "modelsSizeBytes": await asyncio.to_thread(_directory_size, model_dir)}
    except OSError:
        disk_info = {"workspaceUsedBytes": None, "workspaceFreeBytes": None, "workspaceTotalBytes": None,
                     "modelsSizeBytes": await asyncio.to_thread(_directory_size, model_dir)}

    async def safe_call(awaitable, default=None):
        try:
            return await asyncio.wait_for(awaitable, timeout=6.0)
        except Exception:
            return default

    # Parallel best-effort probes avoid spending 5 seconds per missing custom node.
    probes = [safe_call(comfy.system_stats(), None), safe_call(comfy.checkpoints(), [])]
    probes.extend(safe_call(comfy.object_info(node), {}) for node in REQUIRED_NODES)
    probe_results = await asyncio.gather(*probes)
    comfy_stats_raw, checkpoints, *node_infos = probe_results
    comfy_available = comfy_stats_raw is not None or bool(checkpoints)
    comfy_stats = _safe_system_stats(comfy_stats_raw, secrets)
    node_status = [{"name": node, "available": isinstance(info, dict) and node in info}
                   for node, info in zip(REQUIRED_NODES, node_infos)]

    configured = []
    checkpoint_names = set(checkpoints)
    for spec in service.models.values():
        configured.append({"id": _redact(spec.id, secrets)[:64], "family": _redact(spec.family, secrets)[:32], "enabled": bool(spec.enabled),
                           "checkpointExists": spec.checkpoint in checkpoint_names})

    errors, timings = state.snapshot() if state else ([], [])
    durations = [x["durationMs"] for x in timings if x.get("kind") in {"image", "edits"}]
    avg = int(sum(durations) / len(durations)) if durations else None
    max_ms = max(durations) if durations else None
    total_slots = int(getattr(service, "total_slots", settings.concurrency))
    free_slots = int(getattr(service, "free_slots", 0))
    waiting = int(getattr(service, "waiting", 0))
    image_jobs = getattr(service, "image_jobs", None)
    job_summary = None
    if image_jobs is not None:
        try:
            # The journal's SQLite connection belongs to this event loop/thread.
            job_summary = _safe_resource_values(image_jobs.summary(), secrets)
        except Exception:
            job_summary = {"status": "partial"}
    return {
        "status": "ok",
        "gpuManager": await asyncio.to_thread(service.gpu.snapshot) if hasattr(service, "gpu") else {},
        "versions": {"python": platform.python_version(), "fastapi": _package_version("fastapi"),
                     "pillow": _package_version("Pillow"), "comfyuiCommit": commit or None},
        "gpu": gpu,
        "resources": _safe_resource_values(resources, secrets),
        "adaptive": _safe_resource_values(adaptive, secrets),
        "imageJobs": job_summary,
        "disk": disk_info,
        "comfy": {"available": comfy_available, "systemStats": comfy_stats,
                  "requiredNodes": node_status, "checkpoints": [_redact(name, secrets)[:180] for name in sorted(checkpoints)[:100]]},
        "models": configured,
        "queue": {"totalSlots": total_slots, "freeSlots": free_slots, "waiting": waiting,
                  "queueMax": settings.queue_max, "requestTimeoutSeconds": settings.request_timeout,
                  "comfyTimeoutSeconds": settings.comfy_timeout, "concurrency": settings.concurrency,
                  "quarantinedSlots": len(getattr(service, "_quarantined", ()))},
        "recentErrors": errors[-50:],
        "imageJobApiMs": [x["durationMs"] for x in timings if x.get("kind") == "image_jobs"][-20:],
        "timing": {"sampleCount": len(durations), "averageMs": avg, "maximumMs": max_ms,
                   "proxyLimitSeconds": 100, "nearProxyLimit": bool(max_ms is not None and max_ms >= 80_000)},
        "logTails": _tail_logs(Path(os.environ.get("RUNPOD_LOG_DIR", str(workspace / "logs"))), secrets),
    }
