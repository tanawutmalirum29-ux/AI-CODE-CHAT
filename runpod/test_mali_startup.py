"""No GPU, network, or model weights are needed for these checks."""
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
from bridge import mali_startup


class TestMaliStartup(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "llama.log"
        self.path.write_text("offloaded 40/40 layers to GPU\nCUDA0 model buffer size = 29000 MiB\n")
        self.requests = []
        self.text = ["apple", "red", "blue"]
        self.context = 8192

    def urlopen(self, request, timeout):
        url = request if isinstance(request, str) else request.full_url
        self.requests.append(url.rsplit("/", 1)[-1])
        if url.endswith("/props"):
            data = {"default_generation_settings": {"n_ctx": self.context}}
        elif url.endswith("/v1/models"):
            data = {"data": [{"id": "mali", "meta": {"n_ctx_train": 65536}}]}
        else:
            body = json.loads(request.data)
            if len(self.requests) >= 4:
                assert body["messages"][0]["content"][1]["image_url"]["url"].startswith("data:image/png;base64,")
            data = {"choices": [{"message": {"content": self.text.pop(0)}}]}
        return io.BytesIO(json.dumps(data).encode())

    def run_probe(self, mode):
        with patch.object(mali_startup.urllib.request, "urlopen", self.urlopen):
            mali_startup.probe("1234", "mali", "8192", self.path, mode)

    def test_ready_has_no_generation_requests(self):
        self.run_probe("ready")
        self.assertEqual(self.requests, ["props", "models"])

    def test_full_still_checks_text_and_both_images(self):
        self.run_probe("full")
        self.assertEqual(self.requests, ["props", "models", "completions", "completions", "completions"])

    def test_text_only_uses_one_generation_request(self):
        self.run_probe("text")
        self.assertEqual(self.requests, ["props", "models", "completions"])

    def test_wrong_context_still_fails(self):
        self.context = 4096
        with self.assertRaises(ValueError):
            self.run_probe("ready")
        self.assertEqual(self.requests, ["props", "models"])

    def test_missing_gpu_offload_still_fails(self):
        self.path.write_text("offloaded 30/40 layers to GPU")
        with self.assertRaises(SystemExit):
            self.run_probe("ready")
        self.assertEqual(self.requests, ["props", "models"])

    def test_ready_continues_if_log_omits_gpu_telemetry(self):
        self.path.write_text("model has unused tensor blk.40.unknown.weight")
        self.run_probe("ready")
        self.assertEqual(self.requests, ["props", "models"])

    def test_full_still_requires_gpu_evidence(self):
        self.path.write_text("model has unused tensor blk.40.unknown.weight")
        with self.assertRaises(SystemExit):
            self.run_probe("full")
        self.assertEqual(self.requests, ["props", "models"])

    def test_ready_rejects_observed_insufficient_gpu_memory(self):
        self.path.write_text("offloaded 40/40 layers to GPU\nCUDA0 model buffer size = 10000 MiB\n")
        with self.assertRaises(SystemExit):
            self.run_probe("ready")

    def test_late_gpu_log_fields_are_found_without_full_log_scan(self):
        self.path.write_bytes(b"x"*(3*1024*1024)+b"\noffloaded 40/40 layers to GPU\nCUDA0 model buffer size = 29000 MiB\n")
        from bridge.mali_config import log_summary, check_offload
        self.assertTrue(check_offload(log_summary(self.path)))

    def test_full_rejects_bad_vision_response(self):
        self.text = ["apple", "blue", "red"]
        with self.assertRaises(SystemExit):
            self.run_probe("full")


if __name__ == "__main__":
    unittest.main()
