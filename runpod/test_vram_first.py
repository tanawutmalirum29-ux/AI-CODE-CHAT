"""Simulated devices and the actual managed launch policies. No GPU benchmarks."""
import asyncio
import os
from pathlib import Path
import re
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

ROOT = Path(__file__).resolve().parent
sys.path[:0] = [str(ROOT), str(ROOT / "bridge")]

import comfy_nodes
import gpu_control
import image_install
import mali_config
import paint_nodes
import prepare
import storage
from coder import placement
from paint_policy import PAINTER, plan_paint
from params import ImageRequest
from resource_manager import GIB, MIB, launch_flags, managed_placement, model_resource_info, select_profile
from video_models import load_video_models
from video_service import prepare_sampler
from workflows import SULPHUR_ID, build_sulphur_video_workflow, build_wan_video_workflow


def hardware(free=44000, total=46068, mode="auto", model=None):
    sample = {"gpu": {"available": True, "memoryFreeMiB": free, "memoryTotalMiB": total},
              "ram": {"availableBytes": 39 * GIB, "totalBytes": 46.57 * GIB}}
    model = model or {"id": PAINTER, "sizeBytes": storage.catalog()["image"][0].size}
    return {**select_profile(sample, model, mode), "resources": sample}


def test_single_slot_mali_uses_both_cuda_input_tables():
    args = mali_config.llama_args(65536)
    rule, device = args[args.index("--override-tensor") + 1].split("=")
    assert device == "CUDA0" and re.fullmatch(rule, "per_layer_token_embd.weight")
    assert re.fullmatch(rule, "token_embd.weight") and not re.search(rule, "other_token_embd.weight")
    assert args[args.index("--cache-ram") + 1] == "0" and "--kv-offload" in args
    assert "--no-cache-idle-slots" in args and "--no-cache-prompt" not in args


@pytest.mark.parametrize("name,ctx,tight", [("qwen25-coder-14b", 32768, 12288), ("qwen3-coder-30b", 65536, 22000)])
def test_coder_cuda_and_tight_fit_paths(name, ctx, tight, tmp_path):
    device = tmp_path / "nvidia-smi"
    device.write_text("#!/bin/sh\necho 'A40,8.6,46068,500,45568,595,0,36,50,300,4,16,4,16'\n")
    device.chmod(0o700)
    # The same launch command is used before choosing Share or private service.
    args = placement.plan(name, ctx, 45568, 32 * GIB)
    assert args[:4] == ["--n-gpu-layers", "all", "--fit", "off"]
    assert "^token_embd[.]weight$=CUDA0" in args
    assert args[args.index("--load-mode") + 1] == "none"
    # Use an isolated interpreter with bounded synthetic RAM even on a tiny CI runner.
    cli = subprocess.check_output([sys.executable, "-c",
        "import runpy,bridge.resource_manager as r; r.memory_info=lambda:dict(availableBytes=32*r.GIB); "
        "runpy.run_module('coder.placement',run_name='__main__')", name, str(ctx)], text=True,
        cwd=ROOT, env={**os.environ, "PATH": str(tmp_path) + ":" + os.environ["PATH"]})
    assert cli.splitlines() == [*args, *mali_config.SINGLE_SLOT_CACHE]
    auto = placement.plan(name, ctx, tight, 32 * GIB)
    assert "auto" in auto and "--override-tensor" not in auto and auto[auto.index("--fit") + 1] == "on"
    for free, ram in [(None, 32 * GIB), (tight, 2 * GIB), (tight - 1, 32 * GIB)]:
        with pytest.raises(ValueError):
            placement.plan(name, ctx, free, ram)
    weight = placement.PROFILES[name].size / MIB
    log = tmp_path / "llama.log"
    log.write_text(f"offloaded 49/49 layers to GPU\nload_tensors: CUDA0 model buffer size = {weight-10:.2f} MiB\n")
    summary = mali_config.log_summary(log)
    placement.verify(name, summary, True)
    for wrong in ({}, {**summary, "gpuLayers": 42}, {**summary, "cudaModelMiB": weight - 384}):
        with pytest.raises(ValueError):
            placement.verify(name, wrong, True)
    placement.verify(name, {**summary, "gpuLayers": 42}, False)
    placement.verify(name, {}, True, weight + 1024)
    placement.verify(name, {"gpuLayers": 49, "totalLayers": 49}, True, weight + 1024)
    for wrong in ({**summary, "gpuLayers": 42}, {"cudaModelMiB": weight - 384}):
        with pytest.raises(ValueError):
            placement.verify(name, wrong, True, weight + 1024)
    with pytest.raises(ValueError):
        placement.verify(name, {}, True, 512)
    placement.verify(name, {}, False, 2048)



@pytest.mark.parametrize("profile", ["duo", "image", "video", "sulphur"])
def test_managed_comfy_profiles(profile, tmp_path, monkeypatch):
    flags = {"--disable-dynamic-vram", "--lowvram", "--novram", "--cpu-vae", "--highvram", "--gpu-only"}
    monkeypatch.setenv("AICC_PROFILE", profile)
    monkeypatch.setenv("AICC_LOCAL_ROOT", str(tmp_path))
    (tmp_path / "ComfyUI").mkdir()
    comfy_nodes.install(tmp_path / "ComfyUI", tmp_path / "nodes")
    assert (tmp_path / "nodes").read_text().strip() == "aicc_paint_v1"
    plan = hardware(12000 if profile == "duo" else 44000)
    managed_placement(plan, profile, plan["resources"]["gpu"], warm=profile == "duo")
    assert launch_flags(plan, flags)[0] == ["--disable-dynamic-vram"]
    assert launch_flags(plan, flags, cpu_vae=True)[0] == ["--cpu-vae"]
    # A warm child's VRAM cannot be borrowed for admission until it has exited.
    req = ImageRequest(prompt="hello")
    assert plan_paint(plan, req, (1024, 1024), tmp_path)["preload"] == (profile != "duo")
    assert plan_paint(hardware(), req, (1024, 1024), tmp_path)["preload"]
    small = hardware(11000)
    managed_placement(small, profile, small["resources"]["gpu"])
    assert launch_flags(small, flags)[0] == ["--lowvram"]
    manual = hardware(mode="maximum_compatibility")
    managed_placement(manual, profile, manual["resources"]["gpu"], warm=True)
    assert "--novram" in launch_flags(manual, flags)[0]
    assert not plan_paint(manual, req, (1024, 1024), tmp_path, True)["preload"]


@pytest.mark.parametrize("model_id", ["wan-2.2-ti2v-5b", SULPHUR_ID])
def test_video_admission_and_dependencies(model_id, tmp_path):
    sulphur = model_id == SULPHUR_ID
    spec = load_video_models(ROOT / "bridge/config/models.json")[model_id]
    files = storage.catalog()["sulphur" if sulphur else "wan"]
    for i, asset in enumerate(files, 1):
        f = tmp_path / asset.path
        f.parent.mkdir(exist_ok=True, parents=True)
        f.write_bytes(bytes(100*i))
    model = model_resource_info(spec, [tmp_path / "ComfyUI/models/checkpoints"])
    assert model["found"] and model["sizeBytes"] == 600
    sampled = [a for a in files if a.path.endswith(spec.diffusion_model) or "/loras/" in a.path]
    assert model["samplerBytes"] == sum((tmp_path / a.path).stat().st_size for a in sampled)
    model.update(samplerBytes=sum(a.size for a in sampled),
                 sizeBytes=sum(a.size for a in files))
    build = build_sulphur_video_workflow if sulphur else build_wan_video_workflow
    workflow = build(spec, prompt="test", negative="", seed=61, seconds=2, width=640, height=640)
    info = {"AICCVideoLoad": {"input": paint_nodes.VideoLoad.INPUT_TYPES(), "output": ["MODEL"]}}
    comfy = SimpleNamespace(object_info=AsyncMock(return_value=info))
    def setup(sample):
        return asyncio.run(prepare_sampler(comfy, workflow, sample, 640, 640, 49, False))
    tight = hardware(11000, model=model)
    tight["resources"]["ram"]["availableBytes"] = 44*GIB
    assert not setup(tight) and "90" not in workflow
    tight["resources"]["ram"]["availableBytes"] = 8*GIB
    from errors import BridgeError
    with pytest.raises(BridgeError) as error:
        setup(tight)
    assert error.value.code == "system_ram_oom"
    manual = hardware(model=model)
    manual["resources"]["runtime"] = {"mode": "maximum_compatibility"}
    assert not setup(manual)
    comfy.object_info.return_value = {}
    assert not setup(hardware(model=model)) and "90" not in workflow
    comfy.object_info.return_value = info
    assert setup(hardware(model=model))
    sampler = workflow["12" if sulphur else "8"]["inputs"]
    stage = workflow["90"]["inputs"]
    assert sampler["model"] == ["90", 0] and stage["model"] == ["4", 0]
    assert stage["positive"] == sampler["positive"] and stage["negative"] == sampler["negative"]
    assert stage["latent"] == (["10", 0] if sulphur else ["7", 0])
    assert workflow["11" if sulphur else "8"]["inputs"]["noise_seed" if sulphur else "seed"] == 61


def test_live_cuda_recheck_preserves_headroom(monkeypatch):
    device = SimpleNamespace(type="cuda")
    model = SimpleNamespace(load_device=device, model_size=lambda: 27*GIB, loaded_size=lambda: 3*GIB)
    calls = []
    mm = SimpleNamespace(get_free_memory=lambda dev: 31*GIB, extra_reserved_memory=lambda: 3*GIB,
                         load_models_gpu=lambda patches, **kw: calls.append(kw))
    monkeypatch.setitem(sys.modules, "comfy", SimpleNamespace(model_management=mm))
    monkeypatch.setitem(sys.modules, "comfy.model_management", mm)
    def load():
        return paint_nodes.VideoLoad().prepare(model, None, None, None, 12*1024)
    assert load() == (model,) and not calls
    mm.get_free_memory = lambda dev: 40*GIB
    assert load()["result"] == (model,)
    assert calls == [{"force_full_load": True, "memory_required": 9*GIB}]
    model.is_dynamic = lambda: True
    assert load() == (model,) and len(calls) == 1


def test_sulphur_accounts_for_both_free_pools():
    sample = hardware()["resources"]
    gpu, ram = sample["gpu"], sample["ram"]
    assets = storage.catalog()
    prepare.sulphur_memory(gpu, ram, assets, False)
    for pressure in [({**gpu, "memoryFreeMiB": 12000}, ram), (gpu, {**ram, "availableBytes": 10 * GIB})]:
        with pytest.raises(image_install.HardwareError):
            prepare.sulphur_memory(*pressure, assets, False)


def test_hyperswap_uses_workspace_and_current_free(monkeypatch, tmp_path):
    monkeypatch.setenv("HYPERSWAP_HOME", str(tmp_path))
    (tmp_path / "api.key").write_text("x"*40)
    from hyperswap_api import memory_strategy
    assert memory_strategy(44000, 256 * MIB) == "tolerant"
    assert memory_strategy(8200, 256 * MIB) == "moderate"
    assert memory_strategy(4290, 256 * MIB) == "strict"
    assert memory_strategy(None, 256 * MIB) == "strict"


def test_warm_painter_does_not_budget_cuda_weights_twice(monkeypatch, tmp_path):
    monkeypatch.setenv("RUNPOD_POD_ID", "simulation")
    plan = hardware(14000)
    plan["paint"] = plan_paint(plan, ImageRequest(prompt="hello"), (1024, 1024), tmp_path, warm=True)
    monkeypatch.setattr(gpu_control, "gpu_info", lambda: plan["resources"]["gpu"])
    import resource_manager
    monkeypatch.setattr(resource_manager, "memory_info", lambda: {"availableBytes": 8*GIB})
    comfy = SimpleNamespace(_active_model_id=PAINTER, _loaded_model_id=PAINTER, activate_model=AsyncMock(return_value=False))
    manager = gpu_control.GPUManager()
    manager.metrics["loadedMiB"] = 27115
    service = SimpleNamespace(mali=None, comfy=comfy)
    assert asyncio.run(manager.prepare_media(service, SimpleNamespace(id=PAINTER), plan, (1024, 1024))) == (False, None)
