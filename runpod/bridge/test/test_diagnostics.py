from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from diagnostics import DiagnosticsState, _redact, _safe_system_stats, collect_bridge_diagnostics  # noqa: E402
from comfy_client import _safe_node_error_summary  # noqa: E402
from models_config import ModelSpec
from settings import Settings

SECRET = "test-image-secret-0123456789abcdef"


class FakeComfy:
    async def system_stats(self):
        return {"system": {"os": "linux", "python_version": "3.11", "private_path": "/secret"},
                "devices": [{"name": "Fake GPU", "vram_free": 9000, "private_key": SECRET}]}

    async def checkpoints(self):
        return ["present.safetensors"]

    async def object_info(self, node):
        return {node: {}} if node != "CLIPSetLastLayer" else {}


class BridgeDiagnosticsTests(unittest.TestCase):
    def test_redactor_removes_known_tokens_query_password_and_prompt_fields(self):
        raw = f"Bearer {SECRET} https://x.example/api?token={SECRET} https://user:pass@x.example \"prompt\": \"private text\" sk-1234567890abcdef"
        out = _redact(raw, (SECRET,))
        raw += " Authorization: Basic abcdefghijkl eyJabcdefghijk.abcdefghijk.abcdefghijk gsk_123456789012 xai-123456789012 nvapi-123456789012"
        out = _redact(raw, (SECRET,))
        for forbidden in (SECRET, "user:pass", "private text", "secret content", "sk-1234567890abcdef",
                          "abcdefghijkl", "eyJabcdefghijk.abcdefghijk.abcdefghijk", "gsk_123456789012", "xai-123456789012", "nvapi-123456789012"):
            self.assertNotIn(forbidden, out)

    def test_system_stats_are_allow_listed(self):
        out = _safe_system_stats({"system": {"os": "linux", "secret": "x", "path": "/private"},
                                  "devices": [{"name": "GPU", "vram_free": 4, "secret": "x"}], "secret": "x"})
        self.assertEqual(out, {"system": {"os": "linux"}, "devices": [{"name": "GPU", "vram_free": 4}]})


    def test_comfy_node_error_summary_keeps_only_filtered_node_and_exception_fields(self):
        result = _safe_node_error_summary({"node_errors": {"7": {
            "node_type": "KSampler", "errors": [{"exception_type": "RuntimeError", "exception_message": "shape mismatch"}],
            "extra_info": {"current_inputs": {"text": SECRET}, "path": "/private/source"}
        }}})
        self.assertIn("KSampler", result)
        self.assertIn("RuntimeError", result)
        self.assertIn("shape mismatch", result)
        self.assertNotIn(SECRET, result)
        self.assertNotIn("current_inputs", result)
        private = _safe_node_error_summary({"node_errors": {"3": {
            "node_type": "CLIPTextEncode", "errors": [{"exception_type": "ValueError", "exception_message": '"prompt": "my private prompt"'}]
        }}})
        self.assertNotIn("my private prompt", private)


    def test_diagnostics_degrades_gracefully_when_comfyui_is_down(self):
        class DownComfy:
            async def system_stats(self):
                raise OSError("connection refused")
            async def checkpoints(self):
                raise OSError("connection refused")
            async def object_info(self, _node):
                raise OSError("connection refused")
        with tempfile.TemporaryDirectory() as tmp:
            old = {k: os.environ.get(k) for k in ("STORAGE_PATH", "RUNPOD_LOG_DIR", "COMFYUI_PATH")}
            os.environ.update({"STORAGE_PATH": tmp, "RUNPOD_LOG_DIR": str(Path(tmp) / "logs"), "COMFYUI_PATH": str(Path(tmp) / "ComfyUI")})
            try:
                settings = Settings(api_key=SECRET, models_config=Path(tmp) / "models.json", comfy_url="http://127.0.0.1:8188")
                service = SimpleNamespace(models={}, total_slots=1, free_slots=1, waiting=0)
                out = asyncio.run(collect_bridge_diagnostics(settings, DownComfy(), service, DiagnosticsState(secrets=(SECRET,))))
                self.assertEqual(out["status"], "ok")
                self.assertFalse(out["comfy"]["available"])
                self.assertEqual(sum(1 for node in out["comfy"]["requiredNodes"] if not node["available"]), 11)
                self.assertEqual(out["models"], [])
            finally:
                for key, value in old.items():
                    if value is None: os.environ.pop(key, None)
                    else: os.environ[key] = value

    def test_diagnostics_handles_missing_nvidia_smi_and_missing_comfy_nodes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); logs = root / "logs"; logs.mkdir()
            commit_dir = root / "runpod"; commit_dir.mkdir(exist_ok=True)
            (commit_dir / "comfyui-commit.txt").write_text("abc123def456", encoding="utf-8")
            (logs / "bridge.log").write_text(f"Token={SECRET}\n\\\"prompt\\\": \\\"secret content\\\"\nnormal line\n", encoding="utf-8")
            old = {k: os.environ.get(k) for k in ("STORAGE_PATH", "RUNPOD_LOG_DIR", "COMFYUI_PATH")}
            os.environ.update({"STORAGE_PATH": tmp, "RUNPOD_LOG_DIR": str(logs), "COMFYUI_PATH": str(root / "ComfyUI")})
            try:
                settings = Settings(api_key=SECRET, models_config=root / "models.json", comfy_url="http://127.0.0.1:8188")
                service = SimpleNamespace(models={"demo": ModelSpec(id="demo", checkpoint="present.safetensors", family="sdxl", enabled=True)},
                                          total_slots=1, free_slots=0, waiting=2)
                state = DiagnosticsState(secrets=(SECRET,))
                state.error("comfyui_rejected", "image", f"denied {SECRET}", duration_ms=90)
                state.timing("image", 81_000, 200)
                with patch("diagnostics._gpu_info", return_value={"available": False, "errorCode": "FileNotFoundError"}):
                    out = asyncio.run(collect_bridge_diagnostics(settings, FakeComfy(), service, state))
                self.assertFalse(out["gpu"]["available"])
                self.assertEqual(out["versions"]["comfyuiCommit"], "abc123def456")
                self.assertFalse(next(n for n in out["comfy"]["requiredNodes"] if n["name"] == "CLIPSetLastLayer")["available"])
                self.assertEqual(out["models"][0], {"id": "demo", "family": "sdxl", "enabled": True, "checkpointExists": True})
                self.assertEqual(out["queue"]["freeSlots"], 0)
                self.assertTrue(out["timing"]["nearProxyLimit"])
                joined = str(out)
                self.assertNotIn(SECRET, joined)
                self.assertNotIn("secret content", joined)
                self.assertNotIn("/private", joined)
            finally:
                for k, v in old.items():
                    if v is None: os.environ.pop(k, None)
                    else: os.environ[k] = v


if __name__ == "__main__":
    unittest.main()
