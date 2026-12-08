from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
loader = importlib.util.spec_from_file_location("local_gpu_worker", ROOT / "local-worker" / "worker.py")
worker = importlib.util.module_from_spec(loader)
loader.loader.exec_module(worker)


class LocalWorkerTests(unittest.TestCase):
    def test_private_file_and_lifecycle_state_are_atomic(self):
        with tempfile.TemporaryDirectory() as temp:
            storage = Path(temp)
            worker.private_write(storage / "state.json", '{"value":1}')
            self.assertEqual(json.loads((storage / "state.json").read_text()), {"value": 1})
            worker.private_write(storage / "state.json", '{"value":2}')
            self.assertEqual(json.loads((storage / "state.json").read_text()), {"value": 2})
            if os.name != "nt":
                self.assertEqual((storage / "state.json").stat().st_mode & 0o777, 0o600)
            self.assertEqual(list(storage.glob(".worker-*")), [])

    @unittest.skipIf(os.name == "nt", "symlink privilege varies on Windows")
    def test_private_write_rejects_symlink(self):
        with tempfile.TemporaryDirectory() as temp:
            storage = Path(temp)
            (storage / "target").write_text("safe")
            (storage / "key").symlink_to(storage / "target")
            with self.assertRaises(RuntimeError):
                worker.private_write(storage / "key", "new")
            self.assertEqual((storage / "target").read_text(), "safe")

    def test_comfy_process_never_inherits_provider_keys(self):
        with patch.dict(os.environ, {"IMAGE_API_KEY": "private-image-key", "AWS_SECRET_ACCESS_KEY": "private-aws-key",
                                    "HF_TOKEN": "private-token", "PATH": "normal-path"}):
            env = worker.clean_env()
        self.assertNotIn("IMAGE_API_KEY", env)
        self.assertNotIn("AWS_SECRET_ACCESS_KEY", env)
        self.assertNotIn("HF_TOKEN", env)
        self.assertEqual(env["PATH"], "normal-path")

    def test_lifecycle_lock_rejects_concurrent_start(self):
        with tempfile.TemporaryDirectory() as temp:
            storage = Path(temp)
            with worker.lifecycle_lock(storage):
                with self.assertRaises(OSError):
                    with worker.lifecycle_lock(storage):
                        pass

    def test_invalid_private_config_fails_before_start(self):
        with tempfile.TemporaryDirectory() as temp:
            storage = Path(temp)
            worker.private_write(storage / "worker.json", json.dumps({"comfy_path": "relative"}))
            with self.assertRaises(RuntimeError):
                worker.load_config(storage)

    def test_pid_reuse_and_wrong_script_are_never_signalled(self):
        try:
            import psutil
        except ImportError:
            self.skipTest("local process verification dependency psutil not installed")
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "sleep.py"
            path.write_text("import time\ntime.sleep(30)\n")
            valid = worker._spawn(Path(temp), "ownership-test", sys.executable, path, [], worker.clean_env())
            process = psutil.Process(valid["pid"])
            try:
                if os.name == "nt":
                    self.assertEqual(valid["windows_process_group"], process.pid)
                else:
                    self.assertNotIn("windows_process_group", valid)
                self.assertIsNotNone(worker.identity_process(valid))
                wrong_time = {**valid, "created": process.create_time() - 20}
                wrong_script = {**valid, "script": str(path.parent / "unrelated.py")}
                self.assertIsNone(worker.identity_process(wrong_time))
                self.assertIsNone(worker.identity_process(wrong_script))
                worker._stop_record(wrong_time)
                worker._stop_record(wrong_script)
                self.assertTrue(process.is_running())
                worker._stop_record(valid)
                process.wait(timeout=5)
            finally:
                if process.is_running():
                    process.terminate()
                    process.wait(timeout=5)

    def test_legacy_process_without_owned_group_never_receives_console_event(self):
        try:
            import psutil
        except ImportError:
            self.skipTest("local process verification dependency psutil not installed")
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "legacy.py"
            path.write_text("import time\ntime.sleep(30)\n")
            # Reproduce a pre-marker/inherited-console process, without a new group.
            process = subprocess.Popen([sys.executable, str(path)], stdin=subprocess.DEVNULL,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                real = psutil.Process(process.pid)
                record = {"pid": process.pid, "created": real.create_time(), "script": str(path)}
                with patch.object(psutil.Process, "send_signal", side_effect=AssertionError("Console event is unsafe without an owned group")):
                    worker._stop_record(record)
                process.wait(timeout=5)
                self.assertIsNotNone(process.poll())
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)

    def test_bridge_only_update_does_not_stop_comfy_or_touch_models(self):
        with tempfile.TemporaryDirectory() as temp:
            storage = Path(temp)
            worker.save_state(storage, {"bridge": {"pid": 100}, "comfyui": {"pid": 200}})
            models = storage / "model.safetensors"
            models.write_bytes(b"model-data")
            with patch.object(worker, "_stop_record") as stop:
                worker.stop(storage, "bridge")
            self.assertEqual(stop.call_args.args[0], {"pid": 100})
            self.assertEqual(worker.read_state(storage), {"comfyui": {"pid": 200}})
            self.assertEqual(models.read_bytes(), b"model-data")

    def test_scripts_exist_for_both_platforms(self):
        for command in ("setup", "doctor", "start", "stop", "status", "update"):
            self.assertTrue((ROOT / "local-worker" / f"{command}.sh").is_file())
            self.assertTrue((ROOT / "local-worker" / f"{command}.ps1").is_file())
