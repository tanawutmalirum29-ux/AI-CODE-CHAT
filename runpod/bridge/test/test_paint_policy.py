"""Synthetic resource and queue fixtures. These are not GPU benchmarks."""
import asyncio
from pathlib import Path
from types import SimpleNamespace
import sys
from unittest.mock import AsyncMock
import pytest
from fastapi.testclient import TestClient

from test_image_jobs import rig, AUTH, BODY, submit, done
from main import create_app
from params import ImageRequest, parse_request
from errors import BridgeError
from resource_manager import GIB, ResourceManager, image_admission_mib, select_profile
from paint_policy import plan_paint, record_result, batch_allowed, residency_from_history, PAINTER
from paint_profiler import Profiler
from gpu_control import GPUManager
from benchmark_stats import summarize_jobs

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / "benchmark")]
from paint_nodes import PaintLoad, PaintReport
from tune_paint import winner


def hardware(total, free=None):
    r = {"gpu": {"available": True, "name": "mock", "memoryFreeMiB": (free or total)*1024,
                 "memoryTotalMiB": total*1024}, "ram": {"availableBytes": 39*GIB}}
    return dict(select_profile(r, {"id": PAINTER, "sizeBytes": 27*GIB}), resources=r)


def test_headroom_is_hardware_bound(tmp_path):
    req = ImageRequest(prompt="private", performance_mode="maximum_speed")
    def policy(n, free=None):
        return plan_paint(hardware(n, free), req, (1024,1024), tmp_path)
    assert image_admission_mib(8192) == 6144
    assert not policy(24)["preload"] and not policy(48, 7)["preload"]
    assert policy(48)["reserveMiB"] == 3072 and policy(48)["preload"]
    assert policy(80)["tier"] == "throughput"
    assert not batch_allowed(policy(80), 80000, 1)
    assert batch_allowed(policy(80), 80000, 2)
    assert record_result(tmp_path, policy(48), 47*GIB, oom=True)
    assert not policy(48)["preload"] and policy(48)["serial"]
    assert policy(48)["reserveMiB"] > 3072 and policy(80)["preload"]
    assert not any("private" in p.read_text() for p in tmp_path.rglob("*.json"))


def test_invalid_controls():
    for field in ({"performance_mode": "unsafe"}, {"performance_mode":"custom", "reserve_gib":"nan"}):
        with pytest.raises(BridgeError):
            parse_request({"prompt":"test", **field}, SimpleNamespace(max_prompt_chars=500))


def test_comfy_patchers_recheck_before_preload(monkeypatch):
    device = SimpleNamespace(type="cuda")
    model = SimpleNamespace(load_device=device, model_size=lambda: 8*GIB, loaded_size=lambda: 0)
    clip, vae = SimpleNamespace(patcher=model), SimpleNamespace(patcher=model)
    calls = []
    mm = SimpleNamespace(get_free_memory=lambda dev: 18*GIB, load_models_gpu=lambda patches, **kw: calls.append(kw))
    monkeypatch.setitem(sys.modules, "comfy", SimpleNamespace(model_management=mm))
    monkeypatch.setitem(sys.modules, "comfy.model_management", mm)
    load = PaintLoad()
    assert load.prepare(model,clip,vae,8192) == (model,clip,vae) and not calls
    mm.get_free_memory = lambda dev: 42*GIB
    assert load.prepare(model,clip,vae,8192)["result"][0] is model
    assert calls == [{"force_full_load": True, "memory_required": 8*GIB}]
    report = PaintReport().report(model,clip,vae,object(),"id")["ui"]
    assert residency_from_history({"91":report})["offloadedMiB"] == 24*1024
    assert residency_from_history({"91":{"aicc_loaded":[1]}}) == {}


def test_duo_rechecks_after_chat_releases_guard(monkeypatch):
    import gpu_control as control
    monkeypatch.delenv("RUNPOD_POD_ID", raising=False)
    monkeypatch.setattr(control,"gpu_info", lambda: hardware(80, 5)["resources"]["gpu"])
    gpu = GPUManager()
    mali = SimpleNamespace(alive=True, shared=False, sleep=AsyncMock(return_value=72000))
    service = SimpleNamespace(comfy=SimpleNamespace(activate_model=AsyncMock(return_value=True)), mali=mali)
    asyncio.run(gpu.prepare_media(service, SimpleNamespace(id=PAINTER), hardware(80), (512,512)))
    assert not gpu.parallel
    mali.sleep.assert_awaited_once()


@pytest.mark.parametrize("oom", [False,True])
def test_paired_decode_and_oom_keep_both_seeds(rig, monkeypatch, oom):
    fake, settings = rig
    fake.oom_remaining = int(oom)
    monkeypatch.setattr(ResourceManager, "plan", lambda *a,**k: hardware(80))
    app = create_app(settings)
    app.state.service.paint_nodes = app.state.service.latent_pair = app.state.service.fresh_latent = True
    with TestClient(app) as client:
        row = done(client, submit(client, body={**BODY, "performance_mode":"maximum_speed","seed":7,"n":2,"benchmark_fresh":True}).json()["id"])
        assert row["status"] == "completed", row
        assert row["metrics"]["completed_images"] == 2
        graphs = list(fake.prompts.values())
        assert graphs[0]["5"]["inputs"]["seed"] == 7 and graphs[0]["92"]["inputs"]["seed"] == 8
        assert graphs[0]["5"]["inputs"]["latent_image"] == ["94",0]
        assert graphs[0]["94"]["inputs"]["latent"] == ["2",0]
        assert graphs[0]["6"]["inputs"]["samples"] == ["93",0]
        if oom:
            assert [g["5"]["inputs"]["seed"] for g in graphs[1:]] == [7,8]
            assert all("93" not in g and "90" not in g for g in graphs[1:])
            assert row["metrics"]["oom_retries"] == row["metrics"]["oom_count"] == 1
        else:
            assert row["metrics"]["decode_batch"] == 2 and len(graphs) == 1


def test_bounded_tuner_and_costs():
    rows = [dict(case=c, key="a"*64, seconds=t, pixels="same", seed=i//2) for i,(c,t) in
            enumerate(zip(("native","resident","resident","native"),(50,35,34,45)))]
    assert winner(rows) == "resident"
    rows[1]["pixels"] = "different"
    assert winner(rows) is None
    result = summarize_jobs([dict(status="completed", metrics={"generation_seconds": 60, "completed_images": 1,
             "oom_retries":1, "retry_overhead_seconds":10, "sampled_idle_seconds":2})], 3.6)
    assert result["images_per_busy_hour"] == 60 and result["retry_cost"] == .01 and result["sampled_idle_cost"] == .002
    p = Profiler()
    assert p.summary()["sampled_idle_seconds"] is None
    p.enter("KSampler")
    p.step(1)
    p.enter()
    assert len(p.summary()["sampling_step_seconds"]) == 1


def test_synchronous_image_uses_same_vram_policy(rig, monkeypatch):
    fake, settings = rig
    monkeypatch.setattr(ResourceManager, "plan", lambda *a, **k: hardware(45, 43))
    app = create_app(settings)
    app.state.service.paint_nodes = True
    with TestClient(app) as client:
        result = client.post("/v1/images/generations", headers=AUTH, json=BODY)
        assert result.status_code == 200, result.text[:256]
        workflow = next(iter(fake.prompts.values()))
        assert workflow["90"]["class_type"] == "AICCPaintLoad"
        assert workflow["5"]["inputs"]["model"] == ["90", 0]
