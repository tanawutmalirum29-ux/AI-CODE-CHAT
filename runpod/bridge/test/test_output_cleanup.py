from pathlib import Path
from types import SimpleNamespace

import pytest

from output_cleanup import cleanup_output


def ref(filename="own.png", subfolder="", kind="temp"):
    return SimpleNamespace(filename=filename, subfolder=subfolder, type=kind)


def test_removes_only_owned_output_and_keeps_models_other_jobs_and_inputs(tmp_path):
    temp = tmp_path / "temp"
    temp.mkdir()
    (temp / "own.png").write_bytes(b"owned")
    other = temp / "other.png"
    other.write_bytes(b"other job")
    model = tmp_path / "checkpoint.safetensors"
    model.write_bytes(b"weights")
    assert cleanup_output(ref(), temp_dir=temp) is True
    assert other.read_bytes() == b"other job"
    assert model.read_bytes() == b"weights"
    assert cleanup_output(ref("other.png", kind="input"), temp_dir=temp) is False
    assert cleanup_output(ref("checkpoint.safetensors"), temp_dir=tmp_path) is False


def test_nested_video_output_is_supported_after_copy(tmp_path):
    nested = tmp_path / "video"
    nested.mkdir()
    (nested / "clip.mp4").write_bytes(b"video")
    assert cleanup_output(ref("clip.mp4", "video", "output"), output_dir=tmp_path) is True
    assert nested.is_dir()


@pytest.mark.parametrize("item", [ref("../x.png"), ref("x.png", "../../outside"), ref("x.png", "/tmp"),
                                  ref("x.png", "C:\\outside"), ref("x.png:secret"), ref("x.png\x00"),
                                  ref("x.png", "one\\two"), ref("x.png", "", "input")])
def test_paths_cannot_escape_configured_output_root(tmp_path, item):
    assert cleanup_output(item, temp_dir=tmp_path) is False


def test_file_and_directory_symlinks_and_hardlinks_are_rejected(tmp_path):
    target = tmp_path / "original.png"
    target.write_bytes(b"keep")
    root = tmp_path / "temp"
    root.mkdir()
    (root / "own.png").symlink_to(target)
    assert cleanup_output(ref(), temp_dir=root) is False
    (root / "dir").symlink_to(tmp_path, target_is_directory=True)
    assert cleanup_output(ref("original.png", "dir"), temp_dir=root) is False
    hard = root / "hard.png"
    hard.hardlink_to(target)
    assert cleanup_output(ref("hard.png"), temp_dir=root) is False
    assert target.read_bytes() == b"keep"


def test_missing_file_or_configuration_does_not_guess_paths(tmp_path, monkeypatch):
    for key in ("COMFYUI_TEMP_DIR", "COMFYUI_OUTPUT_DIR", "COMFYUI_PATH"):
        monkeypatch.delenv(key, raising=False)
    assert cleanup_output(ref()) is False
    assert cleanup_output(ref(), temp_dir=tmp_path) is False


def test_local_default_comfy_path_and_custom_output_env(tmp_path, monkeypatch):
    temp = tmp_path / "temp"
    temp.mkdir()
    (temp / "own.png").write_bytes(b"owned")
    monkeypatch.setenv("COMFYUI_PATH", str(tmp_path))
    monkeypatch.delenv("COMFYUI_TEMP_DIR", raising=False)
    assert cleanup_output(ref()) is True
    custom = tmp_path / "custom"
    custom.mkdir()
    (custom / "video.mp4").write_bytes(b"owned")
    monkeypatch.setenv("COMFYUI_OUTPUT_DIR", str(custom))
    assert cleanup_output(ref("video.mp4", kind="output")) is True
