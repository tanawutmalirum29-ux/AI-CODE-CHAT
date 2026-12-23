"""Run the real launcher, chat bootstraps and QR issuer against offline services."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from unittest.mock import patch, MagicMock

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import verify_ollama


@pytest.fixture
def launch(tmp_path):
    root, home = tmp_path / "pod", tmp_path / "runpod"
    (home / "bridge").mkdir(parents=True)
    (root / "runpod").mkdir(parents=True)
    for script in ("launch.sh", "model-env.sh", "vision-chat.sh", "story-bootstrap.sh", "start-share.sh"):
        shutil.copy(HERE / script, home)
    (home / "manifests").mkdir()
    shutil.copy(HERE / "manifests/vl.json", home / "manifests/vl.json")
    # Do not run any real installers, port cleanup or process takeover during a test.
    for name in ("stop.sh", "prepare.py", "chat-takeover.py"):
        (home / name).touch()
    for name in ("nvidia-smi", "nvcc", "ss", "ffmpeg", "python3.12", "ollama"):
        executable = home / name
        executable.write_text('#!/bin/bash\n[[ "$1" != stop ]]\n')
        executable.chmod(0o700)
    (home / "qwen4-prompt.sh").write_text('[[ "$1" == --duo && "$AICC_OLLAMA_PORT" == 41001 ]] || exit 2\necho "verified Mali"\n')
    (home / "pod_ports.py").write_text('import sys\nprint("8001" if len(sys.argv)==1 else "41000 41001")')
    (home / "monitor.sh").write_text('monitor_install() { :; }\nstart_ollama() { :; }\nhandoff_api() { :; }\n')
    (home / "verify_ollama.py").write_text('import sys\nassert sys.argv[2:] == ["wut-friend", "--metadata"]')
    for name in ("pair-chat.sh", "image_quickstart.sh", "hyperswap-1a.sh"):
        (home / name).write_text('echo "checked $AICC_PUBLIC_PORT"\nexit "$CHECK_STATUS"\n')
    (home / "bridge/pod_pair.py").write_text(
        'import sys\nfrom pathlib import Path\n'
        f'sys.path.insert(0, {str(HERE / "bridge")!r})\nimport pod_pair\n'
        f'pod_pair.WORKSPACE = Path({str(tmp_path / "workspace")!r})\n'
        'pod_pair.Pairing("testpod", int(sys.argv[1]), sys.argv[2]).issue()\n')
    (home / "share_worker.py").write_text('import sys\nprint("SHARE", *sys.argv[1:])')
    def run(profile, status=0, share=False):
        env = dict(PATH=str(home) + os.pathsep + os.environ["PATH"], RUNPOD_POD_ID="testpod",
                   AICC_HOME=str(home), AICC_SHARE="1" if share else "0", AICC_LOCAL_ROOT=str(root), AICC_PROFILE=profile, CHECK_STATUS=str(status))
        return subprocess.run(["bash", home / "launch.sh"], env=env, capture_output=True, text=True, timeout=10)
    return run


@pytest.mark.parametrize("profile,role", [
    ("14", "chat"), ("32", "chat"), ("vl", "chat"), ("combo", "combo"), ("duo", "combo"),
    ("image", "studio"), ("video", "studio"), ("hyperswap", "hyperswap"),
])
def test_one_fresh_qr_after_service_checks(tmp_path, launch, profile, role):
    venv = {"chat": "runpod/chat-gateway/venv", "hyperswap": "runpod/hyperswap/venv"}.get(role, "venvs/bridge")
    root = tmp_path / "pod"
    python = root / venv / "bin/python"
    python.parent.mkdir(parents=True)
    python.write_text(f'#!/bin/bash\nexec "{sys.executable}" "$@"\n')
    python.chmod(0o700)
    result = launch(profile)
    assert result.returncode == 0, result.stderr
    if profile == "duo":
        assert result.stdout.index("verified Mali") < result.stdout.index("checked 8001")
    if profile in ("vl", "combo"):
        modelfile = (root / "runpod/vision-friend/Modelfile").read_text()
        assert modelfile.splitlines()[0] == "FROM huihui_ai/qwen3.5-abliterated:27b"
        assert "ภาษาไทย" in modelfile
    assert result.stdout.count("QR PNG") == 1
    assert result.stdout.index("checked 8001") < result.stdout.index("QR PNG") < result.stdout.index("API READY")
    assert json.loads((root / "runpod/.pair-8001.json").read_text())["role"] == role
    png = (tmp_path / "workspace/RunPod-8001.png").read_bytes()
    assert png.startswith(b"\x89PNG") and png == (root / "RunPod-8001.png").read_bytes()


def test_no_code_on_failed_api_or_download_only(launch, tmp_path):
    assert launch("vl", 42).returncode == 42
    assert launch("wan").returncode == 0
    assert not (tmp_path / "workspace").exists()


def test_vl_fast_path_checks_vision_without_chat_or_generation():
    opener = MagicMock()
    response = opener.open.return_value.__enter__.return_value
    response.read.return_value = b'{"capabilities":["vision"]}'
    with patch.object(verify_ollama.urllib.request, "build_opener", return_value=opener):
        verify_ollama.verify(41001, "wut-friend", metadata_only=True)
        opener.open.assert_called_once()
        assert opener.open.call_args.args[0].full_url.endswith("/api/show")
        response.read.return_value = b'{}'
        with pytest.raises(RuntimeError, match="Vision"):
            verify_ollama.verify(41001, "wut-friend", metadata_only=True)


@pytest.mark.parametrize("last", ["เขียว", "แดง"])
def test_vision_checks_thai_format_and_distinguishes_images(last):
    opener = MagicMock()
    response = opener.open.return_value.__enter__.return_value
    response.read.side_effect = [b'{"capabilities":["vision"]}', *[
        json.dumps({"done": True, "message": {"content": word}}).encode()
        for word in ("พร้อม", "แดง", last)]]
    with patch.object(verify_ollama.urllib.request, "build_opener", return_value=opener):
        if last == "แดง":
            with pytest.raises(RuntimeError, match="เขียว"):
                verify_ollama.verify(41001, "wut-friend")
        else:
            verify_ollama.verify(41001, "wut-friend")
    a, b = [json.loads(c.args[0].data) for c in opener.open.call_args_list[-2:]]
    assert a["think"] is b["think"] is False
    assert a["messages"][0]["images"] != b["messages"][0]["images"]

@pytest.mark.parametrize("profile", ["14", "32", "vl", "combo", "duo", "image", "video", "sulphur", "hyperswap"])
def test_share_only_after_api_and_without_pairing(profile, launch, tmp_path):
    result = launch(profile, share=True)
    assert result.returncode == 0, result.stderr
    assert result.stdout.index("checked 8001") < result.stdout.index("SHARE " + profile + " 8001")
    assert "QR PNG" not in result.stdout and not (tmp_path / "workspace").exists()
    failed = launch(profile, status=42, share=True)
    assert failed.returncode == 42
    assert "SHARE " not in failed.stdout
