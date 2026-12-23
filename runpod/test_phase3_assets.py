"""Static invariants for RunPod image scripts/config; these do not replace Pod/GPU tests."""
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNPOD = ROOT / "runpod"


class ImageAssetTests(unittest.TestCase):
    def read(self, name):
        return (RUNPOD / name).read_text(encoding="utf-8")

    def test_env_example_has_image_paths_ports_and_placeholders(self):
        env = self.read(".env.example")
        for key in ("HF_HOME=", "COMFYUI_PATH=", "COMFYUI_OUTPUT_DIR=", "STORAGE_PATH=",
                    "IMAGE_API_KEY=", "IMAGE_PORT=8001", "COMFYUI_PORT=8188", "IMAGE_MODEL=qwen-rapid-aio-nsfw-v23"):
            self.assertIn(key, env)
        self.assertIn("REPLACE_WITH_RANDOM_SECRET", env)

    def test_local_coding_ai_is_gone(self):
        for name in ("coding_gateway.py", "gpu_preflight.py", "quickstart.sh"):
            self.assertFalse((RUNPOD / name).exists(), name)
        for name in (".env.example", "setup.sh", "start.sh", "stop.sh", "image_quickstart.sh"):
            text = self.read(name)
            for word in ("vllm", "VLLM", "CODING_API_KEY", "coding_gateway", "INSTALL_CODING_STACK"):
                self.assertNotIn(word, text, f"{word} still in {name}")

    def test_placeholder_image_model_config_remains_fail_closed(self):
        cfg = json.loads((RUNPOD / "bridge/config/models.example.json").read_text())
        self.assertIsNone(cfg["default_model"])
        self.assertFalse(any(m.get("enabled") is True for m in cfg["models"]))

    def test_runtime_image_config_is_qwen_only(self):
        cfg = json.loads((RUNPOD / "bridge/config/models.json").read_text())
        self.assertEqual(cfg["default_model"], "qwen-rapid-aio-nsfw-v23")
        self.assertEqual([m["id"] for m in cfg["models"]], ["qwen-rapid-aio-nsfw-v23"])
        self.assertTrue(cfg["models"][0]["enabled"])
        self.assertEqual(cfg["models"][0]["checkpoint"], "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors")

    def test_image_bootstrap_uses_only_the_pinned_publisher_checkpoint(self):
        self.assertIn("install.sh", self.read("bootstrap.sh"))
        self.assertIn("launch.sh", self.read("install.sh"))
        self.assertIn("image_quickstart.sh", self.read("launch.sh"))
        self.assertIn("image_install.py", self.read("image_quickstart.sh"))
        download = self.read("qwen_download.py")
        self.assertIn("Phr00t/Qwen-Image-Edit-Rapid-AIO", download)
        self.assertIn("Qwen-Rapid-AIO-NSFW-v23.safetensors", download)
        self.assertNotIn("install-wan", self.read("image_install.py"))

    def test_comfyui_must_bind_loopback_and_bridge_is_proxy_facing(self):
        start = self.read("start.sh")
        self.assertIn('--listen 127.0.0.1 --port "$COMFYUI_PORT"', start)
        self.assertIn('bridge_host=0.0.0.0', start)
        self.assertIn('if [[ "${AICC_SHARE:-0}" == 1 ]]; then bridge_host=127.0.0.1', start)
        self.assertIn('HOST="$bridge_host" PORT="$IMAGE_PORT"', start)
        self.assertIn('COMFYUI_URL="http://127.0.0.1:$COMFYUI_PORT"', start)

    def test_scripts_do_not_use_docker_systemd_or_sudo(self):
        for name in ("setup.sh", "start.sh", "stop.sh"):
            self.assertNotRegex(self.read(name), r"\b(?:docker|systemctl|sudo)\b")

    def test_start_is_repeat_safe_and_keeps_paths_on_the_volume(self):
        start = self.read("start.sh")
        self.assertIn('assert_workspace_path PROJECT_SCRIPT_DIR "$SCRIPT_DIR"', start)
        self.assertIn('assert_workspace_path IMAGE_MODELS_CONFIG "$IMAGE_MODELS_CONFIG"', start)

    def test_setup_keeps_persistent_paths(self):
        setup = self.read("setup.sh")
        self.assertIn('assert_workspace_path PROJECT_SCRIPT_DIR "$SCRIPT_DIR"', setup)
        self.assertIn('assert_workspace_path VENV_DIR "$STORAGE_PATH/venvs"', setup)

    def test_runtime_config_stays_ignored_but_example_is_packaged(self):
        ignore = (ROOT / ".gitignore").read_text(encoding="utf-8")
        self.assertIn("runpod/bridge/config/models.json", ignore)
        self.assertIn("!.env.example", ignore)
        self.assertTrue((RUNPOD / ".env.example").is_file())

    def test_env_secrets_are_not_exported_to_unrelated_child_processes(self):
        for name in ("setup.sh", "start.sh", "stop.sh"):
            script = self.read(name)
            self.assertNotIn("set -a", script)
            self.assertIn('source "$ENV_FILE"', script)
        start = self.read("start.sh")
        self.assertIn('IMAGE_API_KEY="$IMAGE_API_KEY"', start)
        self.assertIn('IMAGE_REQUEST_TIMEOUT="${IMAGE_REQUEST_TIMEOUT:-280}"', start)

    def test_api_key_is_never_placed_in_process_arguments(self):
        # `env KEY=secret cmd` leaks the secret via ps and /proc/<pid>/cmdline.
        start = self.read("start.sh")
        logical = start.replace("\\\n", " ")
        pattern = r'(?m)^\s*IMAGE_API_KEY="\$IMAGE_API_KEY" start_service '
        self.assertRegex(start, pattern)
        for line in logical.splitlines():
            if "start_service " in line:
                self.assertNotIn("IMAGE_API_KEY=", line.split("start_service ", 1)[1])

    def test_stop_script_does_not_delete_model_storage(self):
        stop = self.read("stop.sh")
        self.assertNotIn("rm -rf", stop)
        self.assertIn("kill -TERM", stop)
        self.assertIn('if ! matches_expected "$name" "$pid"; then', stop)
        self.assertIn("stop_one bridge || STOP_FAILURE=1", stop)
        self.assertIn("stop_one comfyui || STOP_FAILURE=1", stop)


if __name__ == "__main__":
    unittest.main()
