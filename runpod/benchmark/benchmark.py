#!/usr/bin/env python3
"""Run real, sequential Qwen image jobs and save reproducible measurements.

No GPU numbers are simulated. ``--plan`` prints the test matrix without sending
requests. IMAGE_API_KEY is read from the environment and never written to disk.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import os
from pathlib import Path
import sys
import time
import uuid
from urllib.parse import quote, urlparse

import httpx
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
from benchmark_stats import summarize_jobs  # noqa: E402

MODEL = "qwen-rapid-aio-nsfw-v23"
VRAM_TARGETS = [4, 6, 8, 10, 12, 16, 24, 32, 48, 80, 96]
SIZES = [512, 768, 1024]
QUALITY = {"model": MODEL, "steps": 4, "cfg_scale": 1.0,
           "sampler": "euler_ancestral", "scheduler": "beta", "batch_size": 1}
PROMPTS = {
    "generation": "A red ceramic teapot on a wooden table, soft natural window light, detailed still life.",
    "edit": "Turn the central blue shape into a detailed red ceramic teapot, preserving the composition.",
    "inpaint": "Replace the marked central area with a red ceramic teapot. Preserve the background.",
}
TERMINAL = {"completed", "failed", "cancelled"}
MAX_RESPONSE_BYTES = 70 * 1024 * 1024
SEED = 42


class BenchmarkError(RuntimeError):
    pass


def plan(sizes=SIZES, repeats=3):
    return {"hardware_targets_vram_gib": VRAM_TARGETS, "priority": "RTX 2000 Ada 16GB + RAM 31GB",
            "quality": QUALITY, "seed": 42, "requests_are_sequential": True,
            "jobs_per_hardware": len(sizes) * 3 * (repeats + 1),
            "cases": [{"mode": mode, "size": f"{size}x{size}", "repetition": repeat,
                       "position": "first_request" if repeat == 0 else "subsequent_request"}
                      for size in sizes for mode in PROMPTS for repeat in range(repeats + 1)],
            "measurement_status": "not_run", "gpu_results": None,
            "cold_start_note": "Only the worker's measured cache state establishes cold/warm; first request alone does not."}


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        json.dump(value, handle, ensure_ascii=False, indent=2, allow_nan=False)
        handle.flush()
        os.fsync(handle.fileno())
    tmp.replace(path)


def validate_base(value):
    url = urlparse(value)
    if not url.hostname or url.username or url.password or url.query or url.fragment:
        raise BenchmarkError("Bridge URL must not contain credentials, query parameters or a fragment")
    if url.scheme != "https" and not (url.scheme == "http" and url.hostname in {"127.0.0.1", "localhost", "::1"}):
        raise BenchmarkError("Use HTTPS or a loopback HTTP endpoint through a private tunnel")
    return value.rstrip("/")


def reference(size):
    image = Image.new("RGB", (size, size), (210, 194, 165))
    draw = ImageDraw.Draw(image)
    for x in range(0, size, max(1, size // 16)):
        draw.line((x, 0, x, size), fill=(180, 161, 139), width=2)
    draw.ellipse((size // 4, size // 4, 3 * size // 4, 3 * size // 4), fill=(38, 91, 180))
    mask = Image.new("L", image.size, 0)
    ImageDraw.Draw(mask).rectangle((size // 4, size // 4, 3 * size // 4, 3 * size // 4), fill=255)
    blobs = []
    for item in (image, mask):
        buffer = io.BytesIO()
        item.save(buffer, format="PNG")
        blobs.append(buffer.getvalue())
    return tuple(blobs)


def workload_fingerprint(sizes, repeats, *, code_hash=None):
    """Bind resumption/comparison to the actual inputs and client implementation."""
    fixtures = {}
    for size in sizes:
        image, mask = reference(size)
        fixtures[str(size)] = {"image": hashlib.sha256(image).hexdigest(), "mask": hashlib.sha256(mask).hexdigest()}
    definition = {"seed": SEED, "prompts": PROMPTS, "quality": QUALITY, "sizes": list(sizes),
                  "repeats": repeats, "fixtures": fixtures,
                  "code": code_hash or hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
    return hashlib.sha256(json.dumps(definition, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def verify_case_quality(case):
    """Verify measured metadata; callers separately verify the actual output PNG."""
    quality = (case.get("job") or {}).get("quality") or {}
    for key, expected in QUALITY.items():
        actual = quality.get(key)
        if isinstance(actual, bool) or actual != expected:
            raise BenchmarkError("Worker did not confirm the same model/sampler/steps/CFG/batch; comparison is invalid")
    try:
        size = tuple(int(value) for value in case["size"].split("x"))
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise BenchmarkError("Invalid benchmark case resolution") from exc
    if len(size) != 2 or (quality.get("width"), quality.get("height")) != size or quality.get("weight_precision") != "unchanged":
        raise BenchmarkError("Worker did not confirm the requested resolution and unchanged weight precision")
    return size


def safe_status(data):
    """Store only measurements/status; not echoed prompts, paths or exceptions."""
    if not isinstance(data, dict):
        raise BenchmarkError("Invalid job response")
    keys = {"id", "object", "status", "stage", "progress", "created_at", "updated_at", "started_at",
            "completed_at", "elapsed_seconds", "result_available"}
    result = {k: data[k] for k in keys if k in data and isinstance(data[k], (str, int, float, bool, type(None)))}
    metric_keys = {"queue_seconds", "model_load_seconds", "processing_seconds", "generation_seconds", "total_seconds",
                   "image_count", "completed_images", "cold_start", "peak_vram_bytes", "peak_ram_bytes", "offload_count",
                   "oom_retries", "fresh_sampling", "memory_profile", "per_image_seconds", "oom_count", "retry_overhead_seconds",
                   "average_cpu_percent", "average_vram_mib", "average_gpu_percent", "average_power_w",
                   "sampled_idle_seconds", "postprocess_seconds", "loadedMiB", "offloadedMiB", "decode_batch"}
    metrics = data.get("metrics") if isinstance(data.get("metrics"), dict) else {}
    result["metrics"] = {k: v for k, v in metrics.items() if k in metric_keys}
    stages = metrics.get("stage_seconds")
    if isinstance(stages, dict):
        result["metrics"]["stage_seconds"] = {k: v for k, v in stages.items()
            if k in ("preload", "loader", "sampling", "saving", "text", "decode", "latent")
            and type(v) in (int, float) and math.isfinite(v) and v >= 0}
    steps = metrics.get("sampling_step_seconds")
    if isinstance(steps, list):
        result["metrics"]["sampling_step_seconds"] = [x for x in steps[:512] if type(x) in (int, float) and math.isfinite(x) and x >= 0]
    quality = data.get("quality") if isinstance(data.get("quality"), dict) else {}
    result["quality"] = {k: quality[k] for k in (*QUALITY, "width", "height", "weight_precision")
                         if k in quality and isinstance(quality[k], (str, int, float))}
    if isinstance(data.get("error"), dict):
        code = str(data["error"].get("code") or "unknown")
        result["error_code"] = code if code.replace("_", "").isalnum() and len(code) < 80 else "unknown"
    return result


def safe_hardware(data):
    """Diagnostic reports may contain log excerpts; retain hardware only."""
    if not isinstance(data, dict):
        return {}
    allowed = {"name", "architecture", "compute_capability", "index", "total_bytes", "used_bytes", "free_bytes",
               "available_bytes", "vram_total_bytes", "vram_used_bytes", "vram_free_bytes", "memory_total_bytes",
               "memory_used_bytes", "memory_free_bytes", "memoryTotalMiB", "memoryUsedMiB", "memoryFreeMiB",
               "utilization", "utilization_pct", "utilizationPercent", "temperature", "temperature_c", "temperatureC",
               "driver_version", "driver", "cuda", "cuda_version", "torch", "python", "cores", "logical_cores",
               "physical_cores", "total", "available", "used", "free", "fp16", "bf16", "fp8", "profile", "mode",
               "totalMiB", "usedMiB", "freeMiB", "availableMiB", "totalGB", "freeGB", "usedGB",
               "totalBytes", "availableBytes", "usedBytes", "freeBytes", "hostTotalBytes", "cgroupLimitBytes",
               "swapTotalBytes", "swapFreeBytes", "driverVersion", "computeCapability", "fp16Hardware",
               "bf16Hardware", "fp8Hardware", "logicalCores", "usableCores", "physicalCores", "sizeBytes",
               "family", "format", "found", "errorCode", "sampledAt", "generatedAt", "version", "cudaVersion",
               "powerW", "powerLimitW", "h2dGBps", "d2hGBps", "deviceCopyGBps", "pcieWidth", "pcieGeneration",
               "syncWriteMiBs", "warmReadMiBs", "cudaAvailable", "cudaKernelReady", "bf16Supported", "fp8StorageAvailable", "sdpaAvailable"}
    containers = {"resources", "hardware", "snapshot", "gpus", "gpu", "ram", "memory", "cpu", "disk", "versions",
                  "dtype_support", "capabilities", "plan", "runtime", "model", "torch", "storageProbe"}

    def keep(obj, depth=0):
        if depth > 7:
            return None
        if isinstance(obj, list):
            return [keep(v, depth + 1) for v in obj[:16] if isinstance(v, dict)]
        if not isinstance(obj, dict):
            return None
        out = {}
        for key, value in obj.items():
            if key in containers and isinstance(value, (dict, list)):
                out[key] = keep(value, depth + 1)
            elif key in allowed and isinstance(value, (str, int, float, bool, type(None))):
                out[key] = value[:200] if isinstance(value, str) else value
            elif key in {"compiledArchitectures", "weightDtypes"} and isinstance(value, list):
                out[key] = [v[:80] for v in value[:32] if isinstance(v, str)]
            elif key == "computeCapability" and isinstance(value, list):
                out[key] = [v for v in value[:2] if type(v) is int]
        return out

    return keep(data)


def hardware_identity(snapshot):
    """Only stable observed fields; never compare fluctuating free/used/utilization."""
    resources = snapshot.get("resources") or snapshot
    gpu = resources.get("gpu") or {}
    if isinstance(gpu, list):
        gpu = gpu[0] if gpu else {}
    runtime = resources.get("runtime") or {}
    fields = {
        "gpu": (gpu, ("name", "architecture", "computeCapability", "memoryTotalMiB", "driverVersion")),
        "ram": (resources.get("ram") or {}, ("totalBytes", "cgroupLimitBytes")),
        "cpu": (resources.get("cpu") or {}, ("name", "logicalCores", "physicalCores", "usableCores")),
        "runtime": (runtime, ("mode", "profile")),
        "torch": (runtime.get("torch") or {}, ("version", "cudaVersion", "cudaKernelReady", "compiledArchitectures")),
        "model": (runtime.get("model") or {}, ("sizeBytes", "family", "format", "weightDtypes")),
    }
    return {section + "." + key: values[key] for section, (values, keys) in fields.items()
            if isinstance(values, dict) for key in keys if values.get(key) is not None}


def record_hardware(state, observation):
    measured = hardware_identity(observation)
    if "hardware" not in state:
        state["hardware"] = observation
        state["hardware_identity"] = measured
        state["hardware_identity_check"] = "recorded" if measured else "unknown"
        return
    # Preserve the first snapshot; never relabel earlier jobs after a Pod/driver change.
    original = state.get("hardware_identity") or hardware_identity(state["hardware"])
    state["latest_hardware_observation"] = observation
    changes = sorted(key for key in original.keys() & measured.keys() if original[key] != measured[key])
    if changes:
        state["hardware_mismatch_fields"] = changes
        state["measurement_status"] = "invalid"
        raise BenchmarkError("Worker hardware/runtime changed since this run began; use a new output directory")
    state["hardware_identity_check"] = "matched" if original and original.keys() <= measured.keys() else "partial_or_unknown"


class BridgeClient:
    def __init__(self, base, key, *, timeout=30.0, transport=None):
        self.base = validate_base(base)
        self.client = httpx.Client(headers={"Authorization": "Bearer " + key, "X-Bridge-Owner": "benchmark-v1"},
                                   timeout=httpx.Timeout(timeout, connect=min(timeout, 10.0)),
                                   follow_redirects=False, transport=transport)

    def close(self):
        self.client.close()

    def request(self, method, suffix, **kwargs):
        try:
            with self.client.stream(method, self.base + suffix, **kwargs) as response:
                chunks = []
                total = 0
                for chunk in response.iter_bytes():
                    total += len(chunk)
                    if total > MAX_RESPONSE_BYTES:
                        raise BenchmarkError("Bridge response exceeded safe size")
                    chunks.append(chunk)
                raw = b"".join(chunks)
                if response.status_code >= 400:
                    raise httpx.HTTPStatusError(f"Bridge HTTP {response.status_code}", request=response.request,
                                               response=response)
                if 300 <= response.status_code < 400:
                    raise BenchmarkError("Bridge redirects are forbidden; credentials were not forwarded")
                if suffix.rsplit("/", 2)[-2:-1] == ["content"]:
                    return raw
                return json.loads(raw)
        except (ValueError, TypeError) as exc:
            raise BenchmarkError("Bridge returned invalid JSON") from exc

    def submit_or_recover(self, case):
        key = case["idempotency_key"]
        try:
            return self.request("GET", "/images/jobs/by-key/" + quote(key, safe=""))
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code != 404:
                raise
        body = {"model": MODEL, "prompt": PROMPTS[case["mode"]], "size": case["size"],
                "steps": 4, "cfg_scale": 1.0, "seed": SEED, "n": 1, "benchmark_fresh": True,
                "performance_mode": case.get("performance_mode", "auto")}
        kwargs = {"headers": {"Idempotency-Key": key}}
        if case["mode"] == "generation":
            kwargs["json"] = body
        else:
            source, mask = reference(int(case["size"].split("x")[0]))
            kwargs["data"] = {k: str(v) for k, v in body.items()}
            kwargs["files"] = [("image", ("reference.png", source, "image/png"))]
            if case["mode"] == "inpaint":
                kwargs["files"].append(("mask", ("mask.png", mask, "image/png")))
        # A lost response leaves the same key on disk. Retry only through this
        # Bridge idempotency protocol; never fall back to synchronous creation.
        return self.request("POST", "/images/jobs", **kwargs)


def finite_positive(value):
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise argparse.ArgumentTypeError("must be a finite positive number")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default=os.environ.get("IMAGE_BRIDGE_URL", "http://127.0.0.1:8001/v1"))
    parser.add_argument("--plan", action="store_true", help="Print the matrix without contacting a GPU")
    parser.add_argument("--output", type=Path, default=Path("benchmark-results") / time.strftime("%Y%m%d-%H%M%S"))
    parser.add_argument("--resume", action="store_true", help="Recover the exact run in --output; never create duplicate cases")
    parser.add_argument("--sizes", type=int, nargs="+", choices=SIZES, default=SIZES)
    parser.add_argument("--warm-repeats", type=int, choices=range(1, 21), default=3)
    parser.add_argument("--performance-mode", choices=("auto", "maximum_speed", "maximum_quality",
                        "low_vram", "stability", "cost_efficient"), default="auto")
    parser.add_argument("--expected-vram-gib", type=int, choices=VRAM_TARGETS, help="Operator target label, not a measurement")
    parser.add_argument("--hourly-rate", type=finite_positive, help="Actual GPU price in your chosen currency/hour")
    parser.add_argument("--billed-seconds", type=finite_positive, help="Actual billed allocation time including idle/startup")
    parser.add_argument("--currency", help="Price currency; retained from the original run when resuming")
    parser.add_argument("--poll-seconds", type=finite_positive, default=3.0)
    parser.add_argument("--wait-seconds", type=finite_positive, default=14400.0,
                        help="Client observation limit; on expiry cancel owned work and save its ID")
    args = parser.parse_args(argv)
    matrix = plan(args.sizes, args.warm_repeats)
    for case in matrix["cases"]:
        case["performance_mode"] = args.performance_mode
    if args.plan:
        print(json.dumps(matrix, ensure_ascii=False, indent=2))
        return 0
    key = os.environ.get("IMAGE_API_KEY", "")
    if len(key) < 16:
        parser.error("Set IMAGE_API_KEY in the environment (at least 16 characters); never pass it on the command line")
    base = validate_base(args.base_url)
    code_hash = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    config = {"performance_mode": args.performance_mode, "base_fingerprint": hashlib.sha256(base.encode()).hexdigest(), "sizes": args.sizes,
              "warm_repeats": args.warm_repeats, "quality": QUALITY,
              "workload_sha256": workload_fingerprint(args.sizes, args.warm_repeats, code_hash=code_hash)}
    journal = args.output / "run.json"
    if args.resume:
        if not journal.is_file():
            raise BenchmarkError("No run.json exists in --output")
        state = json.loads(journal.read_text(encoding="utf-8"))
        if state.get("configuration") != config:
            raise BenchmarkError("Resume workload/code/Bridge differs; use the original inputs, implementation and endpoint")
        if state.get("measurement_status") == "invalid":
            raise BenchmarkError("This run failed hardware/quality validation; use a new output directory")
        if args.currency is not None and args.currency[:20] != state.get("currency"):
            raise BenchmarkError("Resume currency differs; start a separate run rather than relabeling recorded costs")
        saved_summary = state.get("summary") or {}
        if args.hourly_rate is None:
            args.hourly_rate = saved_summary.get("hourly_rate")
        if args.billed_seconds is None:
            args.billed_seconds = saved_summary.get("billed_seconds")
    else:
        if journal.exists():
            raise BenchmarkError("Output already contains a run; pass --resume or choose another directory")
        state = {"schema": "ai-code-chat.gpu-benchmark.v1", "configuration": config,
                 "started_at": time.time(), "hardware_target_vram_gib": args.expected_vram_gib,
                 "benchmark_code_sha256": code_hash,
                 "hardware_target_source": "operator_label_not_measurement", "currency": (args.currency or "unspecified")[:20],
                 "cases": [{**case, "idempotency_key": "benchmark-" + uuid.uuid4().hex}
                           for case in matrix["cases"]], "measurement_status": "running"}
        atomic_json(journal, state)

    bridge = BridgeClient(base, key)
    current = None
    try:
        capability = bridge.request("GET", "/capabilities")
        if "ai-code-chat.image-jobs.v1" not in json.dumps(capability):
            raise BenchmarkError("This worker does not advertise the asynchronous image protocol")
        try:
            observation = safe_hardware(bridge.request("GET", "/diagnostics"))
        except (httpx.HTTPError, BenchmarkError):
            observation = {"measurement_status": "unavailable"}
        record_hardware(state, observation)
        for index, case in enumerate(state["cases"]):
            saved_status = case.get("job", {}).get("status")
            if saved_status in {"failed", "cancelled"}:
                continue
            if saved_status == "completed" and case.get("output_file") and case.get("validated") is True:
                verify_case_quality(case)
                saved_file = args.output / Path(case["output_file"]).name
                if saved_file.is_file() and hashlib.sha256(saved_file.read_bytes()).hexdigest() == case.get("output_sha256"):
                    continue
            current = case
            observed_at = time.monotonic()
            deadline = observed_at + args.wait_seconds
            job = case.get("job") or {}
            while not job.get("id"):
                try:
                    job = safe_status(bridge.submit_or_recover(case))
                    if not job.get("id"):
                        raise BenchmarkError("Bridge did not return a job ID")
                    case["job"] = job
                    atomic_json(journal, state)
                except httpx.HTTPStatusError as exc:
                    if exc.response.status_code not in {408, 429, 500, 502, 503, 504, 524}:
                        raise BenchmarkError(f"Submission rejected with HTTP {exc.response.status_code}") from exc
                    if time.monotonic() >= deadline:
                        raise BenchmarkError("Submission outcome is unknown; --resume recovers the same persisted key")
                    time.sleep(min(args.poll_seconds, 10))
                except httpx.TransportError:
                    if time.monotonic() >= deadline:
                        raise BenchmarkError("Submission outcome is unknown; --resume recovers the same persisted key")
                    time.sleep(min(args.poll_seconds, 10))
            job_id = quote(job["id"], safe="")
            while job.get("status") not in TERMINAL:
                if time.monotonic() >= deadline:
                    try:
                        bridge.request("POST", f"/images/jobs/{job_id}/cancel")
                        case["cancel_requested"] = True
                    except (httpx.HTTPError, BenchmarkError):
                        case["cancel_confirmed"] = False
                    atomic_json(journal, state)
                    raise BenchmarkError("Observation deadline reached; inspect saved job ID / resume to confirm cancellation")
                try:
                    job = safe_status(bridge.request("GET", f"/images/jobs/{job_id}"))
                    case["job"] = job
                    atomic_json(journal, state)
                except httpx.HTTPStatusError as exc:
                    if exc.response.status_code not in {408, 429, 500, 502, 503, 504, 524}:
                        raise BenchmarkError(f"Status lookup failed with HTTP {exc.response.status_code}; job ID retained") from exc
                except httpx.TransportError:
                    pass  # GPU work continues; next short poll reconciles it.
                if job.get("status") not in TERMINAL:
                    time.sleep(min(args.poll_seconds, 10))
            case["client_observation_seconds"] = round(time.monotonic() - observed_at, 6)
            if job["status"] == "completed":
                case["validated"] = False
                try:
                    expected_size = verify_case_quality(case)
                except BenchmarkError:
                    case["validation_error"] = "quality_mismatch"
                    state["measurement_status"] = "invalid"
                    raise
                blob = bridge.request("GET", f"/images/jobs/{job_id}/content/0")
                with Image.open(io.BytesIO(blob)) as output:
                    output.verify()
                with Image.open(io.BytesIO(blob)) as output:
                    case["output_size"] = list(output.size)
                    if output.size != expected_size:
                        case["validation_error"] = "output_resolution_mismatch"
                        state["measurement_status"] = "invalid"
                        raise BenchmarkError("Worker changed the requested resolution; comparison is invalid")
                filename = f"{index:03d}-{case['mode']}-{case['size']}.png"
                (args.output / filename).write_bytes(blob)
                try:
                    os.chmod(args.output / filename, 0o600)
                except OSError:
                    pass
                case["output_file"] = filename
                case["output_sha256"] = hashlib.sha256(blob).hexdigest()
                case["validated"] = True
            atomic_json(journal, state)
            print(f"{index + 1}/{len(state['cases'])} {case['mode']} {case['size']}: {job['status']}", flush=True)
        state["measurement_status"] = "completed"
        state["completed_at"] = time.time()
    except KeyboardInterrupt:
        state["measurement_status"] = "interrupted"
        # A single cancellation request is enough; never interrupt unrelated work.
        if current and current.get("job", {}).get("id") and current["job"].get("status") not in TERMINAL:
            try:
                bridge.request("POST", "/images/jobs/" + quote(current["job"]["id"], safe="") + "/cancel")
                current["cancel_requested"] = True
            except (httpx.HTTPError, BenchmarkError):
                current["cancel_confirmed"] = False
        raise BenchmarkError("Interrupted; owned job cancellation requested when possible. --resume verifies its state")
    finally:
        state["summary"] = summarize_jobs([c.get("job", {}) for c in state["cases"]], args.hourly_rate, args.billed_seconds)
        atomic_json(journal, state)
        bridge.close()
    atomic_json(args.output / "summary.json", state["summary"])
    return 0 if all(c["job"]["status"] == "completed" for c in state["cases"]) else 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (BenchmarkError, httpx.HTTPError) as exc:
        # HTTP errors are deliberately not stringified: they may contain URLs.
        print(str(exc) if isinstance(exc, BenchmarkError) else "Bridge network failure; resume the saved run", file=sys.stderr)
        sys.exit(2)
