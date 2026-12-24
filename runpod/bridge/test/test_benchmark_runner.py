import importlib.util
import io
import json
from pathlib import Path

import httpx
import pytest
from PIL import Image

spec = importlib.util.spec_from_file_location("gpu_benchmark", Path(__file__).resolve().parents[2] / "benchmark" / "benchmark.py")
benchmark = importlib.util.module_from_spec(spec)
spec.loader.exec_module(benchmark)
compare_spec = importlib.util.spec_from_file_location("gpu_comparison", Path(__file__).resolve().parents[2] / "benchmark" / "compare.py")
comparison = importlib.util.module_from_spec(compare_spec)
compare_spec.loader.exec_module(comparison)


def test_plan_contains_no_invented_measurements_and_keeps_quality():
    plan = benchmark.plan()
    assert plan["hardware_targets_vram_gib"] == [4, 6, 8, 10, 12, 16, 24, 32, 48, 80, 96]
    assert plan["gpu_results"] is None
    assert plan["measurement_status"] == "not_run"
    assert len(plan["cases"]) == plan["jobs_per_hardware"] == 36
    assert {c["size"] for c in plan["cases"]} == {"512x512", "768x768", "1024x1024"}
    assert plan["quality"] == {"model": "qwen-rapid-aio-nsfw-v23", "steps": 4, "cfg_scale": 1,
                               "sampler": "euler_ancestral", "scheduler": "beta", "batch_size": 1}


@pytest.mark.parametrize("url", ["http://gpu.example/v1", "https://key:secret@gpu.example/v1", "https://gpu.example/v1?key=secret"])
def test_credentials_and_plaintext_internet_urls_rejected(url):
    with pytest.raises(benchmark.BenchmarkError):
        benchmark.validate_base(url)


def test_lost_submit_reply_recovers_without_duplicate_gpu_submission():
    accepted = None
    posts = 0

    def handler(request):
        nonlocal accepted, posts
        assert request.headers["Authorization"] == "Bearer " + "x" * 32
        if request.method == "GET":
            return httpx.Response(200, json=accepted) if accepted else httpx.Response(404)
        posts += 1
        assert request.headers["Idempotency-Key"] == "same-request-key"
        accepted = {"id": "persistent-job", "status": "queued"}
        raise httpx.ReadTimeout("reply lost", request=request)

    client = benchmark.BridgeClient("https://bridge.example/v1", "x" * 32, transport=httpx.MockTransport(handler))
    case = {"mode": "generation", "size": "512x512", "idempotency_key": "same-request-key"}
    with pytest.raises(httpx.ReadTimeout):
        client.submit_or_recover(case)
    assert client.submit_or_recover(case)["id"] == "persistent-job"
    assert posts == 1
    client.close()


def test_redirect_never_forwards_key_to_another_host():
    calls = []

    def handler(request):
        calls.append(str(request.url))
        return httpx.Response(302, headers={"Location": "https://untrusted.example/secret"})

    client = benchmark.BridgeClient("https://bridge.example/v1", "x" * 32, transport=httpx.MockTransport(handler))
    with pytest.raises(benchmark.BenchmarkError, match="redirects"):
        client.request("GET", "/capabilities")
    assert calls == ["https://bridge.example/v1/capabilities"]
    client.close()


def test_diagnostics_and_status_reports_exclude_secret_logs_and_prompts():
    hardware = benchmark.safe_hardware({"logs": ["secret"], "versions": {"python": "3.12", "argv": "SECRET"},
                                        "gpu": [{"name": "GPU", "vram_total_bytes": 16 * 1024**3, "path": "secret"}]})
    assert "secret" not in str(hardware)
    assert "SECRET" not in str(hardware)
    status = benchmark.safe_status({"id": "a", "status": "failed", "prompt": "secret",
                                    "error": {"message": "secret", "code": "cuda_oom"},
                                    "metrics": {"peak_vram_bytes": 1234, "request": "secret"}})
    assert "secret" not in str(status)
    assert status["error_code"] == "cuda_oom"


def test_reference_fixtures_match_each_resolution_and_mask_geometry():
    for side in benchmark.SIZES:
        source, mask = benchmark.reference(side)
        image = Image.open(io.BytesIO(source))
        edit = Image.open(io.BytesIO(mask))
        assert image.size == edit.size == (side, side)
        assert edit.getpixel((0, 0)) == 0
        assert edit.getpixel((side // 2, side // 2)) == 255


def test_comparison_requires_same_matrix_and_keeps_unknown_hardware_unknown(tmp_path):
    state = {"schema": "ai-code-chat.gpu-benchmark.v1", "configuration": {"quality": benchmark.QUALITY,
             "sizes": [512], "warm_repeats": 1, "workload_sha256": benchmark.workload_fingerprint([512], 1)}, "measurement_status": "completed", "hardware_target_vram_gib": 16,
             "cases": [{"mode": "generation", "size": "512x512", "job": {"status": "completed",
                         "quality": {**benchmark.QUALITY, "width": 512, "height": 512, "weight_precision": "unchanged"},
                         "metrics": {"generation_seconds": 100, "image_count": 1}},
                         "validated": True, "output_size": [512, 512], "output_sha256": "a" * 64}], "summary": {"hourly_rate": 1}}
    one, two = tmp_path / "one.json", tmp_path / "two.json"
    one.write_text(json.dumps(state))
    two.write_text(json.dumps(state))
    result = comparison.compare([one, two])
    assert result["comparison"][0]["measured_vram_mib"] is None
    assert result["comparison"][0]["groups"][0]["successful_images"] == 1
    state["configuration"]["sizes"] = [1024]
    two.write_text(json.dumps(state))
    with pytest.raises(ValueError, match="differ"):
        comparison.compare([one, two])


def test_workload_fingerprint_detects_prompt_seed_fixture_and_code_changes(monkeypatch):
    first = benchmark.workload_fingerprint([512], 1, code_hash="code-one")
    assert first != benchmark.workload_fingerprint([512], 1, code_hash="code-two")
    with monkeypatch.context() as patch:
        patch.setitem(benchmark.PROMPTS, "generation", "a different workload")
        assert first != benchmark.workload_fingerprint([512], 1, code_hash="code-one")
    with monkeypatch.context() as patch:
        patch.setattr(benchmark, "SEED", 99)
        assert first != benchmark.workload_fingerprint([512], 1, code_hash="code-one")
    with monkeypatch.context() as patch:
        patch.setattr(benchmark, "reference", lambda _size: (b"different-image", b"different-mask"))
        assert first != benchmark.workload_fingerprint([512], 1, code_hash="code-one")


def test_hardware_preserves_initial_snapshot_and_ignores_fluctuating_pressure():
    original = {"resources": {"gpu": {"name": "GPU-A", "memoryTotalMiB": 16384, "memoryFreeMiB": 15000},
                              "ram": {"totalBytes": 32, "availableBytes": 20},
                              "runtime": {"torch": {"version": "2.9", "cudaVersion": "12.8"}}}}
    state = {}
    benchmark.record_hardware(state, original)
    pressure = {"resources": {"gpu": {"name": "GPU-A", "memoryTotalMiB": 16384, "memoryFreeMiB": 2000},
                              "ram": {"totalBytes": 32, "availableBytes": 10},
                              "runtime": {"torch": {"version": "2.9", "cudaVersion": "12.8"}}}}
    benchmark.record_hardware(state, pressure)
    assert state["hardware"] == original
    assert state["hardware_identity_check"] == "matched"
    changed = {"resources": {"gpu": {"name": "GPU-B", "memoryTotalMiB": 49152}}}
    with pytest.raises(benchmark.BenchmarkError, match="changed"):
        benchmark.record_hardware(state, changed)
    assert state["hardware"] == original
    assert state["measurement_status"] == "invalid"


def test_actual_nested_torch_and_checkpoint_metadata_are_preserved_but_secrets_are_dropped():
    report = benchmark.safe_hardware({"resources": {"runtime": {"torch": {
        "version": "2.9.0", "cudaVersion": "12.8", "cudaAvailable": True, "cudaKernelReady": True,
        "bf16Supported": True, "fp8StorageAvailable": True, "computeCapability": [8, 9],
        "compiledArchitectures": ["sm_89"], "api_key": "secret"},
        "model": {"family": "qwen", "sizeBytes": 1000, "weightDtypes": ["BF16"], "path": "secret"}}}})
    assert report["resources"]["runtime"]["torch"]["version"] == "2.9.0"
    assert report["resources"]["runtime"]["torch"]["cudaVersion"] == "12.8"
    assert report["resources"]["runtime"]["torch"]["compiledArchitectures"] == ["sm_89"]
    assert report["resources"]["runtime"]["model"]["weightDtypes"] == ["BF16"]
    assert "secret" not in str(report)


def test_comparison_rejects_completed_but_unverified_or_changed_quality(tmp_path):
    case = {"mode": "generation", "size": "512x512", "validated": True, "output_size": [512, 512],
            "output_sha256": "a" * 64, "job": {"status": "completed", "quality": {
                **benchmark.QUALITY, "width": 512, "height": 512, "weight_precision": "unchanged"}}}
    state = {"schema": "ai-code-chat.gpu-benchmark.v1", "configuration": {"quality": benchmark.QUALITY,
             "sizes": [512], "warm_repeats": 1, "workload_sha256": benchmark.workload_fingerprint([512], 1)},
             "measurement_status": "running", "cases": [case]}
    path = tmp_path / "run.json"
    case["validated"] = False
    path.write_text(json.dumps(state))
    with pytest.raises(ValueError, match="validation"):
        comparison.compare([path])
    case["validated"] = True
    case["job"]["quality"]["steps"] = 3
    path.write_text(json.dumps(state))
    with pytest.raises(ValueError, match="quality"):
        comparison.compare([path])
    case["job"]["quality"]["steps"] = 4
    case["output_size"] = [256, 256]
    path.write_text(json.dumps(state))
    with pytest.raises(ValueError, match="dimensions"):
        comparison.compare([path])


class CompletedBridge:
    def __init__(self, wrong_quality=False):
        self.submissions = 0
        self.wrong_quality = wrong_quality
        image = Image.new("RGB", (512, 512), (200, 100, 50))
        output = io.BytesIO()
        image.save(output, format="PNG")
        self.png = output.getvalue()

    def request(self, method, suffix, **kwargs):
        if suffix == "/capabilities":
            return {"protocol": "ai-code-chat.image-jobs.v1"}
        if suffix == "/diagnostics":
            return {"resources": {"gpu": {"name": "TEST-ONLY-NO-GPU", "memoryTotalMiB": 16384}}}
        if suffix.endswith("/content/0"):
            return self.png
        raise AssertionError((method, suffix))

    def submit_or_recover(self, case):
        self.submissions += 1
        return {"id": "job-" + str(self.submissions), "status": "completed", "created_at": self.submissions,
                "quality": {**benchmark.QUALITY, "steps": 3 if self.wrong_quality else 4,
                            "width": 512, "height": 512, "weight_precision": "unchanged"},
                "metrics": {"generation_seconds": 3, "completed_images": 1, "image_count": 1}}

    def close(self):
        pass


def test_resume_preserves_billing_and_rejects_currency_relabeling(tmp_path, monkeypatch):
    bridge = CompletedBridge()
    monkeypatch.setattr(benchmark, "BridgeClient", lambda *_args: bridge)
    monkeypatch.setenv("IMAGE_API_KEY", "x" * 32)
    args = ["--sizes", "512", "--warm-repeats", "1", "--output", str(tmp_path)]
    assert benchmark.main([*args, "--hourly-rate", "1", "--billed-seconds", "90", "--currency", "USD"]) == 0
    assert bridge.submissions == 6
    assert benchmark.main([*args, "--resume"]) == 0
    assert bridge.submissions == 6
    state = json.loads((tmp_path / "run.json").read_text())
    assert state["currency"] == "USD"
    assert state["summary"]["hourly_rate"] == 1
    assert state["summary"]["billed_seconds"] == 90
    with pytest.raises(benchmark.BenchmarkError, match="currency"):
        benchmark.main([*args, "--resume", "--currency", "EUR"])


def test_runner_marks_wrong_quality_invalid_and_comparison_refuses_it(tmp_path, monkeypatch):
    bridge = CompletedBridge(wrong_quality=True)
    monkeypatch.setattr(benchmark, "BridgeClient", lambda *_args: bridge)
    monkeypatch.setenv("IMAGE_API_KEY", "x" * 32)
    with pytest.raises(benchmark.BenchmarkError, match="comparison is invalid"):
        benchmark.main(["--sizes", "512", "--warm-repeats", "1", "--output", str(tmp_path)])
    state = json.loads((tmp_path / "run.json").read_text())
    assert state["measurement_status"] == "invalid"
    assert state["cases"][0]["validated"] is False
    assert state["cases"][0]["validation_error"] == "quality_mismatch"
    with pytest.raises(ValueError, match="validation"):
        comparison.compare([tmp_path / "run.json"])
