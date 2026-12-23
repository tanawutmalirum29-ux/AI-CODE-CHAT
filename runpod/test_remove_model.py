"""Local fixtures for model removal. No GPU, real model, Volume or network required."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import remove_model
import storage


def put(path, data=b"weight"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def install_fixture(root, name):
    files = {put(root / asset.path) for asset in storage.catalog()[name]}
    return files


@pytest.mark.parametrize("old", ["14", "32", "combo", "vl", "mali4", "mali4u", "mali17", "mali06"])
def test_retired_removal_requires_interactive_confirmation(tmp_path,old):
    with pytest.raises(ValueError,match="clean-retired"):
        remove_model.cleanup(tmp_path, old, "remove", apply=True)


@pytest.mark.parametrize("old,new,discard,retain", [
    ("duo", "image", "qwen4", "image"), ("video", "image", "wan", "image"),
    ("video", "wan", "image", "wan"), ("hyperswap", "qwen4", "hyperswap", "qwen4"),
    ("duo", "qwen4", "image", "qwen4"),
])
def test_switch_preserves_new_model(tmp_path, old, new, discard, retain):
    removed = install_fixture(tmp_path, discard)
    kept = install_fixture(tmp_path, retain)
    remove_model.cleanup(tmp_path, old, new, apply=True)
    assert not any(path.exists() for path in removed - kept)
    assert all(path.exists() for path in kept)


def test_partial_downloads_and_unsafe_targets(tmp_path):
    root = tmp_path / "pod"
    model = root / storage.catalog()["image"][0].path
    part = put(Path(str(model) + ".part"))
    ranges = put(Path(str(part) + ".ranges"))
    outside = put(tmp_path / "volume/retained")
    model.symlink_to(outside)
    with pytest.raises(ValueError):
        remove_model.cleanup(root, "image", "remove", apply=True)
    with pytest.raises(ValueError):
        remove_model.cleanup(root, "../../volume/retained", "remove", apply=True)
    assert part.exists() and ranges.exists() and outside.exists()
    model.unlink()
    remove_model.cleanup(root, "image", "remove", apply=True)
    assert not part.exists() and not ranges.exists() and outside.exists()


def test_streamed_remove_stops_gateway_without_starting_a_new_model(tmp_path):
    repo, local = tmp_path / "repo", tmp_path / "pod"
    shutil.copytree(HERE, repo / "runpod", ignore=shutil.ignore_patterns(".env", "__pycache__", "*.pyc"))
    # A remove-only invocation must not take over unrelated GPU processes.
    (repo / "runpod/chat-takeover.py").write_text("raise SystemExit(40)")
    for args in (["init", "-b", "main"], ["add", "."],
                 ["-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-m", "test"]):
        subprocess.run(["git", "-C", repo, *args], check=True)
    files = install_fixture(local, "qwen4")
    gateway = put(local / "runpod/chat-gateway/pod_chat.py", b"import time; time.sleep(60)")
    env = dict(os.environ, RUNPOD_POD_ID="testpod", AICC_REMOVE="qwen4", AICC_LOCAL_ROOT=str(local),
               AICC_STORAGE="ephemeral", GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0=f"url.{repo}.insteadOf",
               GIT_CONFIG_VALUE_0="https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git")
    env.pop("AICC_MODEL", None)
    command = (HERE / "install.sh").read_bytes()
    def run(**settings):
        return subprocess.check_output(["bash"], input=command, env={**env, **settings}, timeout=15)
    process = subprocess.Popen([sys.executable, gateway], env=env)
    try:
        (gateway.parent / "server.pid").write_text(str(process.pid))
        assert b"image ephemeral" in run(AICC_PLAN="1", AICC_MODEL="image")
        assert b"qwen4" in run(AICC_PLAN="1")
        assert process.poll() is None and all(path.exists() for path in files)
        assert b"MODEL READY" not in run(AICC_PLAN="0")
        assert process.wait(timeout=3) == -15
        assert all(not path.exists() for path in files)
        assert gateway.exists()
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait()
