#!/usr/bin/env python3
"""Compare real benchmark journals by identical mode/resolution and cache state."""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
from benchmark_stats import summarize_jobs  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))
from benchmark import BenchmarkError, verify_case_quality  # noqa: E402


def compare(paths):
    results = []
    expected = None
    for path in paths:
        state = json.loads(Path(path).read_text(encoding="utf-8"))
        if state.get("schema") != "ai-code-chat.gpu-benchmark.v1":
            raise ValueError("Only measured gpu-benchmark.v1 journals are supported")
        config = state.get("configuration") or {}
        if not re.fullmatch(r"[0-9a-f]{64}", str(config.get("workload_sha256") or "")):
            raise ValueError("Benchmark workload fingerprint is missing; rerun the same verified implementation")
        if state.get("measurement_status") == "invalid" or state.get("hardware_mismatch_fields"):
            raise ValueError("Benchmark failed hardware or output validation")
        definition = {k: config.get(k) for k in ("sizes", "warm_repeats", "quality", "workload_sha256")}
        if expected is not None and definition != expected:
            raise ValueError("Model/quality/resolutions/repetition count differ; rerun the same matrix before comparing")
        expected = definition
        for case in state["cases"]:
            if case.get("validation_error"):
                raise ValueError("Benchmark output validation failed")
            if (case.get("job") or {}).get("status") == "completed":
                if case.get("validated") is not True:
                    raise ValueError("Completed case has not passed output validation")
                try:
                    size = verify_case_quality(case)
                except BenchmarkError as exc:
                    raise ValueError("Measured quality differs from the requested benchmark") from exc
                if case.get("output_size") != list(size) or not re.fullmatch(r"[0-9a-f]{64}", str(case.get("output_sha256") or "")):
                    raise ValueError("Verified output dimensions/checksum missing")
        resources = state.get("hardware", {}).get("resources") or state.get("hardware", {})
        gpu = resources.get("gpu") or {}
        if isinstance(gpu, list):
            gpu = gpu[0] if gpu else {}
        group_keys = sorted({(c["mode"], c["size"]) for c in state["cases"]})
        groups = []
        for mode, size in group_keys:
            jobs = [c.get("job", {}) for c in state["cases"] if c["mode"] == mode and c["size"] == size]
            groups.append({"mode": mode, "size": size,
                           **summarize_jobs(jobs, (state.get("summary") or {}).get("hourly_rate"))})
        results.append({"performance_mode": config.get("performance_mode"), "run": Path(path).parent.name, "gpu": gpu.get("name"),
                        "measured_vram_mib": gpu.get("memoryTotalMiB"),
                        "target_label_vram_gib": state.get("hardware_target_vram_gib"),
                        "status": state.get("measurement_status"), "currency": state.get("currency"),
                        "summary": state.get("summary"), "groups": groups})
    if results:
        baseline = results[0]
        for run in results[1:]:
            if run["status"] != "completed" or baseline["status"] != "completed":
                continue
            for before, after in zip(baseline["groups"], run["groups"]):
                change = {}
                for k in ("average_seconds_per_image", "images_per_busy_hour", "warm_model_job_seconds", "cold_model_job_seconds"):
                    if before.get(k) and after.get(k) is not None:
                        change[k] = round(100 * (after[k] / before[k] - 1), 3)
                if run["currency"] == baseline["currency"] and run["currency"] not in (None, "unspecified"):
                    a = (before.get("busy_cost_estimate") or {}).get("per_successful_image")
                    b = (after.get("busy_cost_estimate") or {}).get("per_successful_image")
                    if a and b is not None:
                        change["busy_cost_per_success"] = round(100 * (b / a - 1), 3)
                after["percent_change_from_first_run"] = change
    return {"comparison": results,
            "notes": ["Target labels are operator declarations; measured hardware may be unknown.",
                      "Compare successful output rate, memory and allocated costs together, not speed alone.",
                      "Review actual PNGs for visual quality; benchmark timings cannot establish image quality.",
                      "Seed/prompts/reference images/benchmark code match; completed case settings and output dimensions are verified.",
                      "File-identical weights still require operator checkpoint checksum verification.",
                      "Different currencies/prices or incomplete matrices must not be ranked as directly equivalent."]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runs", nargs="+", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(compare(args.runs), ensure_ascii=False, indent=2, allow_nan=False))
    except (OSError, ValueError, KeyError, TypeError):
        parser.exit(2, "Cannot compare: invalid journal or different benchmark configurations\n")
