"""Control-path tests only. No timings or VRAM figures here are benchmarks."""
import asyncio
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE / "bridge")]
import gpu_control as gc
import mali_config as mc
from comfy_nodes import pins
from torch_runtime import prefer_cu130


def test_pinned_default_and_custom_context(monkeypatch):
    monkeypatch.delenv("AICC_CONTEXT", raising=False)
    assert mc.context_size() == 8192
    for n in (4,8,16,32,64):
        assert mc.context_size(str(n) + "K") == 1024*n
    assert mc.context_size("12000") == 12032
    args = mc.llama_args(12288)
    assert args[:6] == ["--ctx-size","12288","--fit","off","--n-gpu-layers","all"]
    assert "--cpu-moe" not in args
    assert args[args.index("--reasoning")+1] == "off"
    for n in (0, -1, 4000, 2000000, "64MB", "auto", "8K --cpu-moe"):
        with pytest.raises(ValueError):
            mc.context_size(n)
    with pytest.raises(ValueError):
        mc.check_context(16384, 8192, {})
    with pytest.raises(ValueError):
        mc.check_context(16384, 16384, {"n_ctx_train":8192})


def test_logs_distinguish_unknown_weights_from_mtp_and_scheduled_experts(tmp_path):
    path = tmp_path / "logs"
    path.write_text("""print_info: arch = qwen4exp
print_info: n_layer = 40
print_info: n_layer_all = 41
load_tensors: offloaded 41/41 layers to GPU
load_tensors: layer  12 assigned to device CUDA0, is_swa = 0
model has unused tensor blk.40.nextn.hnorm.weight (size = 32768 bytes) -- ignoring
model has unused tensor blk.33.attn.weird.weight (size = 42 bytes) -- ignoring
node #172 (MUL_MAT_ID): ffn_moe_gate-12 ( 2KiB) [CUDA0 1.weight] use=1,c=1:
llama_model: CPU_Mapped model buffer size =   99.12 MiB
llama_kv_cache: CUDA0 KV buffer size =   256.00 MiB
flash_attn = auto
n_batch = 1024
n_ubatch = 512
do not include this private text""")
    summary = mc.log_summary(path)
    assert summary["unusedMtp"] == summary["unusedUnknown"] == 1
    assert summary["gpuLayers"] == 41 and summary["batch"] == 1024
    assert summary["cpuModelMiB"] == 99.12 and summary["kvMiB"] == 256
    assert "private" not in str(summary)
    assert mc.trace_summary(path)["expertMatmulDevices"] == {12:["CUDA0"]}


def test_build_selection_and_pinned_nodes():
    a40 = {"driverVersion":"595.112.07","computeCapability":"8.6"}
    assert prefer_cu130(a40, "12.9", 31)
    assert not prefer_cu130(a40, "13.1", 31)
    assert not prefer_cu130(a40, "12.9", 8)
    assert not prefer_cu130({**a40,"driverVersion":"535.0.0"}, "12.2", 31)
    assert not prefer_cu130({**a40,"computeCapability":"7.0"}, "12.3", 31)
    assert list(pins("")) == []
    assert list(pins("test/example@" + "a"*40))[0][1] == "example"
    for spec in ("owner/repo@main", "../foo@" + "f"*40, "x/repo@" + "g"*40):
        with pytest.raises(ValueError):
            list(pins(spec))


def test_reclaim_is_observed(monkeypatch):
    assert gc.handoff_target("image", 3000, 39000) == 40976
    assert gc.handoff_target("duo", 3000, 0) == 34 * 1024
    samples = iter([3100, 14000, 44000])
    calls = []
    monkeypatch.setattr(gc,"gpu_info",lambda: {"memoryFreeMiB":next(samples), "memoryTotalMiB":46068})
    monkeypatch.setattr(gc.time,"sleep",calls.append)
    assert gc.verify_handoff("duo",34816) == 44000 and len(calls)==2
    monkeypatch.setattr(gc,"gpu_info",lambda: {})
    with pytest.raises(SystemExit):
        gc.verify_handoff("duo",34816)


def test_co_residency_requires_real_headroom_and_guards_chat(monkeypatch):
    manager = gc.GPUManager()
    monkeypatch.delenv("AICC_GPU_MODE",raising=False)
    plan = {"model":{"sizeBytes":22*1024**3},"resources":{"gpu":{"available":True,"memoryFreeMiB":41000}}}
    share = manager.can_share
    assert not share({}, plan["model"], (512,512))
    assert not share({"available":True, "memoryFreeMiB":10000},plan["model"], (512,512))
    assert not share(plan["resources"]["gpu"],plan["model"], (1536,1024))
    monkeypatch.delenv("RUNPOD_POD_ID",raising=False)
    monkeypatch.setattr(gc,"gpu_info",lambda: plan["resources"]["gpu"])
    async def test():
        mali = SimpleNamespace(alive=True,shared=False,sleep=AsyncMock())
        comfy = SimpleNamespace(activate_model=AsyncMock(return_value=True))
        service = SimpleNamespace(mali=mali,comfy=comfy)
        spec = SimpleNamespace(id="qwen")
        await manager.prepare_media(service,spec,plan,(1024,1024))
        assert manager.parallel and mali.shared and not mali.sleep.called
        async with manager.chat_slot(service,10) as borrowed:
            assert borrowed
            monkeypatch.setenv("AICC_GPU_MODE","serial")
            switch = asyncio.create_task(manager.prepare_media(service,spec,plan,(1024,1024)))
            await asyncio.sleep(0)
            assert not switch.done() and not mali.sleep.called
        await switch
        assert not manager.parallel
        mali.sleep.assert_awaited_once()
    asyncio.run(test())


@pytest.mark.skipif(os.name != "posix", reason="RunPod lock is POSIX")
def test_jobs_block_bootstrap_until_exit(tmp_path,monkeypatch):
    import fcntl
    monkeypatch.setenv("AICC_LOCAL_ROOT",str(tmp_path))
    (tmp_path/"runpod").mkdir()
    with (tmp_path/"runpod/gpu.lock").open("w") as installer:
        with gc.pod_job():
            with pytest.raises(BlockingIOError):
                fcntl.flock(installer,fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(installer,fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(RuntimeError):
            with gc.pod_job():
                pytest.fail("accepted job during takeover")


@pytest.mark.skipif(not hasattr(os, "pidfd_open"), reason="RunPod runs on Linux")
def test_only_the_verified_standalone_process_can_be_replaced():
    import subprocess
    from mali_process import InitialServer
    command = [sys.executable, "-c", "import time; print('ready', flush=True); time.sleep(30)"]
    with subprocess.Popen(command, stdout=subprocess.PIPE) as child:
        try:
            assert child.stdout.readline() == b"ready\n"
            with pytest.raises(ValueError):
                InitialServer(child.pid, command + ["different"])
            server = InitialServer(child.pid, command)
            assert server.poll() is None
            server.terminate()
            assert server.wait(3) == 0
        finally:
            if child.poll() is None:
                child.terminate()


def test_pinned_qwen4exp_ple_and_nextn_evidence(tmp_path):
    args = mc.llama_args(65536)
    assert args[args.index("--lazy-mode")+1] == "off"
    assert args[args.index("--load-mode")+1] == "none"
    assert args[args.index("--override-tensor")+1] == "^(per_layer_)?token_embd[.]weight$=CUDA0"
    path = tmp_path / "llama.log"
    header = """print_info: arch = qwen4exp
print_info: n_layer = 40
print_info: n_layer_all = 41
load_tensors: offloaded 42/42 layers to GPU
load_tensors: CUDA_Host model buffer size = 0.00 MiB
load_tensors: CUDA0 model buffer size = 28764.89 MiB
"""
    lines = "".join(f"model has unused tensor {name} (size = {size} bytes) -- ignoring\n"
                    for name, size in mc.MTP_BLOCK.items())
    assert len(mc.MTP_BLOCK) == 30 and sum(".nextn." in name for name in mc.MTP_BLOCK) == 6
    path.write_text(header + lines)
    summary = mc.log_summary(path)
    assert summary["unusedMtp"] == 30 and summary["unusedUnknown"] == 0
    assert summary["cpuModelMiB"] == 0 and summary["cudaModelMiB"] == 28764.89
    mc.check_offload(summary)
    path.write_text(header + lines.replace("blk.40.attn_k.", "blk.39.attn_k.").replace("17825792 bytes","1 bytes"))
    assert mc.log_summary(path)["unusedUnknown"] == 2
    path.write_text(header.replace("qwen4exp","other") + lines)
    assert mc.log_summary(path)["unusedUnknown"] == 30
    # Even full layer offload does not prove the PLE input left lazy CPU mapping.
    for wrong in ("", header.replace("42/42","40/42"), header.replace("28764.89","17262.98"),
                  header.replace("28764.89", "28249.58"),
                  header+"add: tensor per_layer_token_embd.weight (size = 10986 MiB) lazy read enabled\n"):
        path.write_text(wrong)
        with pytest.raises(ValueError):
            mc.check_offload(mc.log_summary(path))
