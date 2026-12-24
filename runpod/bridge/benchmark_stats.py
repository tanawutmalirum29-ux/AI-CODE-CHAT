"""Aggregate observed job measurements, without inventing missing GPU counters.

Prices are supplied by the operator in their chosen currency per GPU-hour. Busy
cost includes failed/cancelled attempts; allocated cost additionally includes
idle/startup time when the operator supplies the actual billed duration.
"""
from __future__ import annotations

import math
from statistics import mean
from typing import Iterable

TERMINAL = {"completed", "failed", "cancelled"}


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) and value >= 0 else None


def _mean(values):
    values = [v for v in values if v is not None]
    return round(mean(values), 6) if values else None


def _max(values):
    values = [v for v in values if v is not None]
    return max(values) if values else None


def summarize_jobs(rows: Iterable[dict], hourly_rate=None, billed_seconds=None) -> dict:
    """Accept public job records with status and metrics; never inspect prompts.

    Null means unmeasured. ``cold_start`` describes the worker's observed model
    cache state, not cold OS file caches or Pod provisioning. VRAM/RAM are sampled
    system-wide high-water marks, so other applications can contribute.
    """
    records = [r for r in rows if isinstance(r, dict)]
    ended = [r for r in records if r.get("status") in TERMINAL]
    successes = sorted((r for r in ended if r.get("status") == "completed"),
                       key=lambda r: r.get("created_at") or 0)
    failed = sum(r.get("status") == "failed" for r in ended)
    cancelled = sum(r.get("status") == "cancelled" for r in ended)

    def metric(r, key):
        return number((r.get("metrics") or {}).get(key))

    count = sum(int(metric(r, "completed_images") or metric(r, "image_count") or 0) for r in successes)
    durations = [metric(r, "generation_seconds") for r in ended]
    known_durations = [v for v in durations if v is not None]
    busy_seconds = sum(known_durations) if known_durations else None
    busy_complete = bool(ended) and len(known_durations) == len(ended)
    timings = [number(t) for r in successes for t in (r.get("metrics") or {}).get("per_image_seconds", [])]
    offloads = [metric(r, "offload_count") for r in ended]
    rate = number(hourly_rate)
    billed = number(billed_seconds)

    def costs(seconds):
        if rate is None or seconds is None:
            return None
        total = rate * seconds / 3600
        per_image = total / count if count else None
        return {"total": round(total, 8),
                "per_successful_image": round(per_image, 8) if per_image is not None else None,
                "per_100_images": round(per_image * 100, 6) if per_image is not None else None,
                "per_1000_images": round(per_image * 1000, 6) if per_image is not None else None}

    def cache_time(cold):
        return _mean([metric(r, "generation_seconds") for r in successes
                      if (r.get("metrics") or {}).get("cold_start") is cold])

    def measured_cost(rows, field):
        values = [metric(r, field) for r in rows]
        if rate is None or not values or None in values:
            return None
        return round(sum(values) * rate / 3600, 8)

    speed = count * 3600 / busy_seconds if busy_complete and busy_seconds else None
    first = min(successes, key=lambda r: r.get("created_at") or 0) if successes else None
    return {
        "images_per_busy_hour": round(speed, 3) if speed is not None else None,
        "images_per_billed_hour": round(count * 3600 / billed, 3) if billed else None,
        "model_load_cost": measured_cost(ended, "model_load_seconds"),
        "failed_cost": measured_cost([r for r in ended if r.get("status") == "failed"], "generation_seconds"),
        "retry_cost": measured_cost([r for r in ended if metric(r, "oom_retries")], "retry_overhead_seconds"),
        "sampled_idle_cost": measured_cost(ended, "sampled_idle_seconds"),
        "oom_count": sum(int(metric(r, "oom_count") or 0) for r in ended) if all(metric(r, "oom_count") is not None for r in ended) else None,
        "jobs": len(records), "terminal_jobs": len(ended), "successful_jobs": len(successes),
        "failed_jobs": failed, "cancelled_jobs": cancelled, "successful_images": count,
        "failure_rate": failed / (failed + len(successes)) if failed + len(successes) else None,
        "first_model_load_seconds": metric(first, "model_load_seconds") if first else None,
        "first_image_job_seconds": metric(first, "generation_seconds") if first else None,
        "average_seconds_per_image": _mean(timings),
        "cold_model_job_seconds": cache_time(True), "warm_model_job_seconds": cache_time(False),
        "model_cache_unknown_jobs": sum((r.get("metrics") or {}).get("cold_start") is None for r in successes),
        "average_queue_seconds": _mean([metric(r, "queue_seconds") for r in ended]),
        "sampled_peak_vram_bytes": _max([metric(r, "peak_vram_bytes") for r in ended]),
        "sampled_peak_ram_bytes": _max([metric(r, "peak_ram_bytes") for r in ended]),
        "offload_count": int(sum(offloads)) if offloads and all(v is not None for v in offloads) else None,
        "oom_retries": int(sum(metric(r, "oom_retries") or 0 for r in ended)),
        "busy_seconds": round(busy_seconds, 6) if busy_seconds is not None else None,
        "busy_measurement_complete": busy_complete,
        "hourly_rate": rate, "busy_cost_estimate": costs(busy_seconds) if busy_complete else None,
        "billed_seconds": billed, "allocated_cost": costs(billed),
        "measurement_notes": [
            "Load, idle samples, failed work and retries may overlap. Do not add them to the job cost.",
            "Missing measurements remain null; sampled memory peaks may miss short spikes.",
            "Cold/warm labels refer to the worker model cache, not OS caches or provisioning.",
            "Busy cost includes observed failed/cancelled work; allocated cost needs actual billed seconds.",
            "If a terminal job duration is missing, busy_seconds is only an observed lower bound and busy cost is null.",
            "First model-load time belongs to the first successful image job; a later observed load never replaces a missing first measurement.",
            "Failure rate excludes user cancellations; rates/prices are operator-supplied, not provider quotes.",
        ],
    }
