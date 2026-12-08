import math
from benchmark_stats import summarize_jobs


def job(status, seconds, *, cold=None, images=1, offloads=None):
    return {"status": status, "created_at": seconds, "metrics": {
        "generation_seconds": seconds, "image_count": images,
        "completed_images": images if status == "completed" else 0,
        "per_image_seconds": [seconds / images] if status == "completed" else [],
        "cold_start": cold, "offload_count": offloads,
    }}


def test_failures_and_idle_time_are_included_in_cost_not_hidden():
    result = summarize_jobs([job("completed", 300, cold=True), job("completed", 100, cold=False),
                             job("failed", 200)], hourly_rate=0.36, billed_seconds=1000)
    assert result["successful_images"] == 2
    assert result["failure_rate"] == 1 / 3
    assert result["busy_cost_estimate"]["per_successful_image"] == 0.03
    assert result["allocated_cost"]["per_successful_image"] == 0.05
    assert result["allocated_cost"]["per_100_images"] == 5
    assert result["allocated_cost"]["per_1000_images"] == 50
    assert result["cold_model_job_seconds"] == 300
    assert result["warm_model_job_seconds"] == 100


def test_missing_counters_are_unknown_not_zero():
    result = summarize_jobs([job("completed", 100), {"status": "failed", "metrics": {}}])
    assert result["offload_count"] is None
    assert result["sampled_peak_vram_bytes"] is None
    assert result["first_model_load_seconds"] is None
    assert result["warm_model_job_seconds"] is None
    assert result["busy_cost_estimate"] is None
    assert result["busy_measurement_complete"] is False


def test_no_successes_and_invalid_prices_never_create_fake_cost_per_image():
    assert summarize_jobs([job("failed", 50)], hourly_rate=1)["busy_cost_estimate"]["per_successful_image"] is None
    for price in (math.nan, math.inf, -1, True, "0.1"):
        assert summarize_jobs([job("completed", 50)], hourly_rate=price)["busy_cost_estimate"] is None


def test_cancellation_is_separate_but_costs_resources():
    result = summarize_jobs([job("cancelled", 100, offloads=2), job("completed", 50, offloads=0)], hourly_rate=1)
    assert result["failure_rate"] == 0
    assert result["cancelled_jobs"] == 1
    assert result["busy_seconds"] == 150
    assert result["offload_count"] == 2


def test_partial_busy_time_cannot_masquerade_as_complete_per_image_cost():
    result = summarize_jobs([job("completed", 100), {"status": "failed", "metrics": {}}],
                            hourly_rate=1.0, billed_seconds=900)
    assert result["busy_seconds"] == 100
    assert result["busy_measurement_complete"] is False
    assert result["busy_cost_estimate"] is None
    assert result["allocated_cost"]["per_successful_image"] == 0.25


def test_unknown_first_load_is_not_replaced_by_a_later_warm_load():
    first = job("completed", 100, cold=True)
    later = job("completed", 120, cold=False)
    later["metrics"]["model_load_seconds"] = 2.0
    result = summarize_jobs([later, first])
    assert result["first_model_load_seconds"] is None
    first["metrics"]["model_load_seconds"] = 65.0
    assert summarize_jobs([later, first])["first_model_load_seconds"] == 65.0
