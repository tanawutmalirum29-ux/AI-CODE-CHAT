from __future__ import annotations

import json
import os
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from models_config import ModelSpec
from resource_manager import (GIB, MIB, MODES, ResourceManager, _cgroup_memory, collect_resources,
                              gpu_info, launch_flags, memory_info, model_resource_info, probe_comfy_flags,
                              select_profile)
from workflows import build_workflow
from errors import BridgeError


def resources(vram=16, free=None, ram=32, available=None):
    return {"gpu": {"available": True, "memoryTotalMiB": vram * 1024,
                    "memoryFreeMiB": (vram - 0.5 if free is None else free) * 1024},
            "ram": {"totalBytes": ram * GIB, "availableBytes": (ram - 2 if available is None else available) * GIB},
            "disk": {"freeBytes": 100 * GIB}}


class AdaptiveResourcesTests(unittest.TestCase):
    def test_capacity_matrix_and_pressure(self):
        expected = {4: "experimental", 6: "ultra_low_memory", 8: "ultra_low_memory", 12: "low_memory",
                    16: "balanced_low_memory", 24: "balanced", 32: "performance", 48: "performance", 96: "high_performance"}
        for capacity, profile in expected.items():
            with self.subTest(capacity=capacity):
                self.assertEqual(select_profile(resources(capacity))["profile"], profile)
        self.assertEqual(select_profile(resources(48, free=7))["profile"], "ultra_low_memory")

    def test_24gb_blackwell_uses_gpu_first_with_qwen_aio(self):
        gpu = resources(24_467 / 1024, free=24_465 / 1024, ram=28.87)
        model = {"sizeBytes": 28_431_840_023, "family": "qwen"}
        supported = {"--lowvram", "--novram", "--highvram", "--gpu-only", "--cache-ram", "--cpu-vae",
                     "--disable-dynamic-vram", "--disable-smart-memory", "--reserve-vram"}
        for mode in ("auto", "maximum_performance"):
            plan = select_profile(gpu, model, mode)
            self.assertEqual(plan["profile"], "balanced")
            self.assertTrue(plan["prefer_vram"])
            self.assertIn("model_offload_expected", plan["warnings"])
            self.assertEqual(launch_flags(plan, supported)[0], ["--reserve-vram", "0.5"])
        self.assertFalse(select_profile(gpu, model, "balanced")["prefer_vram"])
        self.assertFalse(select_profile(gpu, model, oom_retry=1)["prefer_vram"])
        self.assertIn("--novram", launch_flags(select_profile(gpu, model, "maximum_compatibility"), supported)[0])

    def test_gpu_first_respects_free_vram_and_explicit_settings(self):
        flags = {"--lowvram", "--reserve-vram", "--cpu-vae"}
        for mode in ("auto", "maximum_performance"):
            plan = select_profile(resources(24, free=10), mode=mode)
            self.assertFalse(plan["prefer_vram"])
            self.assertIn("--lowvram", launch_flags(plan, flags)[0])
        high = select_profile(resources(16), mode="maximum_performance")
        self.assertTrue(high["prefer_vram"])
        self.assertEqual(launch_flags(high, flags, cpu_vae=True)[0], ["--reserve-vram", "0.5", "--cpu-vae"])
        self.assertIn("--lowvram", launch_flags(select_profile(resources(16)), flags)[0])
        unknown = resources(24)
        unknown["gpu"]["memoryFreeMiB"] = None
        self.assertFalse(select_profile(unknown)["prefer_vram"])

    def test_model_pressure_is_advisory_and_actual_ram_disk_pressure_blocks(self):
        plan = select_profile(resources(16, ram=31), {"sizeBytes": 45 * GIB, "family": "qwen"})
        self.assertIn("model_may_exceed_combined_memory", plan["warnings"])
        self.assertEqual(plan["blockers"], [])  # file bytes alone do not prove runtime OOM
        low = resources(16, available=1)
        low["disk"]["freeBytes"] = MIB
        self.assertEqual(set(select_profile(low)["blockers"]), {"system_ram_pressure", "disk_space_low"})

    def test_undefined_memory_stays_unknown(self):
        plan = select_profile({})
        self.assertIsNone(plan["effective_vram_gib"])
        self.assertIsNone(plan["offload_count"])
        self.assertFalse(plan["quality_changes"])
        self.assertFalse(plan["vae_tiling"])
        self.assertEqual(plan["blockers"], [])

    def test_requested_mode_does_not_claim_runtime_cli_changed(self):
        r = resources(48)
        r["runtime"] = {"profile": "performance", "mode": "auto"}
        plan = select_profile(r, mode="maximum_compatibility")
        self.assertTrue(plan["restart_required"])
        self.assertEqual(plan["active_profile"], "performance")
        self.assertEqual(plan["profile"], "ultra_low_memory")

    def test_actual_supported_cli_flags_only_and_no_quality_flags(self):
        supported = {"--lowvram", "--novram", "--reserve-vram", "--disable-dynamic-vram", "--disable-fast-disk", "--cache-ram"}
        for mode in MODES:
            flags, _ = launch_flags(select_profile(resources(16), mode=mode), supported)
            self.assertTrue(all(flag in supported for flag in flags if flag.startswith("--")))
            self.assertLessEqual(sum(flag in flags for flag in ("--lowvram", "--novram", "--highvram", "--gpu-only")), 1)
            self.assertFalse(any("fp8" in flag or "fp16" in flag or "fast" == flag for flag in flags))
        high, _ = launch_flags(select_profile(resources(96)), supported)
        self.assertNotIn("--lowvram", high)
        self.assertNotIn("--novram", high)
        modern, _ = launch_flags(select_profile(resources(8)), supported)
        self.assertIn("--lowvram", modern)  # fallback if dynamic cannot initialize; documented no-op otherwise
        compat, _ = launch_flags(select_profile(resources(16), mode="maximum_compatibility"), supported)
        self.assertIn("--disable-dynamic-vram", compat)
        self.assertIn("--novram", compat)
        legacy, _ = launch_flags(select_profile(resources(8)), {"--lowvram"})
        self.assertEqual(legacy, ["--lowvram"])
        empty, warnings = launch_flags(select_profile(resources(8)), set())
        self.assertEqual(empty, [])
        self.assertIn("installed_comfy_missing_memory_flag", warnings)

    def test_cpu_vae_requires_actual_cli_support(self):
        with self.assertRaises(RuntimeError):
            launch_flags(select_profile(resources()), set(), cpu_vae=True)

    def test_installed_cli_probe_fails_closed(self):
        with patch("resource_manager.subprocess.run", return_value=SimpleNamespace(returncode=0, stdout="--listen IP --port PORT --output-directory DIR --lowvram")):
            self.assertIn("--lowvram", probe_comfy_flags("python", Path("/tmp")))
        with patch("resource_manager.subprocess.run", return_value=SimpleNamespace(returncode=1, stdout="secret error")):
            with self.assertRaisesRegex(RuntimeError, "--help failed"):
                probe_comfy_flags("python", Path("/tmp"))

    def test_cgroup_v2_and_v1_actual_available_memory(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "memory.max").write_text(str(31 * GIB))
            (root / "memory.current").write_text(str(25 * GIB))
            self.assertEqual(_cgroup_memory(root), {"limitBytes": 31 * GIB, "availableBytes": 6 * GIB})
            (root / "memory.stat").write_text(f"inactive_file {10*GIB}\nfile_dirty {GIB}\nfile_writeback {2*GIB}\n")
            self.assertEqual(_cgroup_memory(root), {"limitBytes": 31 * GIB, "availableBytes": 13 * GIB})
            with (root / "memory.stat").open("a") as stats:
                stats.write(f"anon {6*GIB}\nfile {18*GIB}\n")
            usage = _cgroup_memory(root)
            self.assertEqual((usage["chargedBytes"], usage["anonBytes"], usage["fileBytes"],
                              usage["inactiveCleanBytes"]), (25*GIB, 6*GIB, 18*GIB, 7*GIB))
            (root / "memory.max").write_text("max")
            (root / "memory.limit_in_bytes").write_text(str(16 * GIB))
            (root / "memory.usage_in_bytes").write_text(str(12 * GIB))
            self.assertEqual(_cgroup_memory(root), {"limitBytes": 16 * GIB, "availableBytes": 4 * GIB})

    def test_host_ram_is_capped_by_container_limit(self):
        fake = SimpleNamespace(virtual_memory=lambda: SimpleNamespace(total=256 * GIB, available=100 * GIB),
                               swap_memory=lambda: SimpleNamespace(total=0, free=0))
        with patch.dict("sys.modules", {"psutil": fake}), patch("resource_manager._cgroup_memory", return_value={"limitBytes": 31 * GIB, "availableBytes": 5 * GIB}):
            mem = memory_info()
        self.assertEqual(mem["totalBytes"], 31 * GIB)
        self.assertEqual(mem["availableBytes"], 5 * GIB)
        self.assertEqual(mem["usedBytes"], 26 * GIB)
        self.assertEqual(mem["hostTotalBytes"], 256 * GIB)

    def test_old_driver_preserves_vram_when_compute_cap_unsupported(self):
        old_driver = subprocess.CalledProcessError(1, "nvidia-smi")
        result = SimpleNamespace(stdout="NVIDIA RTX 2000 Ada, 16376, 1000, 15376, 550.0, 80, 64\n")
        with patch("resource_manager.subprocess.run", side_effect=[old_driver, result]):
            gpu = gpu_info("0")
        self.assertTrue(gpu["available"])
        self.assertEqual(gpu["memoryFreeMiB"], 15376)
        self.assertIsNone(gpu["fp8Hardware"])
        self.assertEqual(gpu["utilizationPercent"], 80)

    def test_nvidia_reports_unsupported_fields_as_unknown(self):
        result = SimpleNamespace(stdout="NVIDIA RTX 2000 Ada, 8.9, 16376, 1000, 15376, 550.0, [N/A], [N/A]\n")
        with patch("resource_manager.subprocess.run", return_value=result):
            gpu = gpu_info("0")
        self.assertIsNone(gpu["temperatureC"])
        self.assertTrue(gpu["fp8Hardware"])
        self.assertEqual(gpu["architecture"], "Ada")

    def test_model_inspection_reads_header_only_and_rejects_escape(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            header = json.dumps({"x": {"dtype": "BF16", "shape": [1], "data_offsets": [0, 2]}}).encode()
            (root / "model.safetensors").write_bytes(struct.pack("<Q", len(header)) + header + b"00")
            info = model_resource_info(ModelSpec("qwen", "model.safetensors", "qwen"), [root])
            self.assertTrue(info["found"])
            self.assertEqual(info["weightDtypes"], ["BF16"])
            self.assertNotIn(str(root), json.dumps(info))
            self.assertFalse(model_resource_info(ModelSpec("bad", "../model.safetensors", "qwen"), [root])["found"])

    def test_telemetry_names_sampled_system_peaks_honestly(self):
        r = resources()
        r["gpu"]["memoryUsedMiB"] = 1000
        r["ram"]["usedBytes"] = 4 * GIB
        manager = ResourceManager()
        with patch.object(manager, "sample", return_value=r):
            telemetry = manager.observe()
        self.assertEqual(telemetry["peakVramBytes"], 1000 * MIB)
        self.assertIn("includes other programs", telemetry["measurement"])


def tile_schema(name):
    source = "samples" if name == "VAEDecodeTiled" else "pixels"
    dtype = "LATENT" if name == "VAEDecodeTiled" else "IMAGE"
    return {"input": {"required": {source: [dtype], "vae": ["VAE"], "tile_size": ["INT", {"min": 64, "max": 4096, "step": 64, "default": 512}],
                                     "overlap": ["INT", {"min": 0, "max": 256, "step": 32, "default": 64}]}},
            "output": ["IMAGE" if source == "samples" else "LATENT"]}


class TilingTests(unittest.TestCase):
    def test_tiling_is_explicit_and_keeps_generation_quality_parameters(self):
        spec = ModelSpec("sdxl", "test.safetensors", "sdxl", steps=4, cfg_scale=1, sampler="euler_ancestral", scheduler="beta")
        params = dict(prompt="cat", negative="", seed=42, steps=4, cfg=1.0, size=(1024, 1024))
        plain = build_workflow("txt2img", spec, **params)
        tiled = build_workflow("txt2img", spec, **params, memory_options={"vae_tiling": True}, node_schemas={"VAEDecodeTiled": tile_schema("VAEDecodeTiled")})
        self.assertEqual(plain["7"]["class_type"], "VAEDecode")
        self.assertEqual(tiled["7"]["class_type"], "VAEDecodeTiled")
        self.assertEqual(plain["6"], tiled["6"])
        self.assertEqual(plain["5"], tiled["5"])

    def test_encoding_and_decoding_tiling_use_real_schema_defaults(self):
        spec = ModelSpec("sdxl", "test.safetensors", "sdxl")
        schemas = {name: tile_schema(name) for name in ("VAEEncodeTiled", "VAEDecodeTiled")}
        graph = build_workflow("img2img", spec, prompt="cat", negative="", seed=1, steps=30, cfg=6, size=(768, 768),
                               image_name="image.png", memory_options={"vae_tiling": True}, node_schemas=schemas)
        self.assertEqual(graph["9"]["class_type"], "VAEEncodeTiled")
        self.assertEqual(graph["9"]["inputs"]["overlap"], 64)

    def test_missing_node_or_unknown_required_field_is_not_guessed(self):
        spec = ModelSpec("sdxl", "test.safetensors", "sdxl")
        for schema in ({}, {"VAEDecodeTiled": {"input": {"required": {"unexpected": ["INT"]}}}}):
            with self.assertRaises(BridgeError) as exc:
                build_workflow("txt2img", spec, prompt="cat", negative="", seed=1, steps=30, cfg=6, size=(512, 512),
                               memory_options={"vae_tiling": True}, node_schemas=schema)
            self.assertEqual(exc.exception.code, "memory_node_unavailable")
