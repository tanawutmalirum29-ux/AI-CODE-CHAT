"""Runtime cache contract tests with a local stand-in for object storage."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import runtime_cache as rc
import global_volume as gv


@pytest.fixture
def mounted(tmp_path, monkeypatch):
    mount = tmp_path / "workspace"
    mount.mkdir()
    (mount / gv.DIRECTORY).mkdir()
    fd = os.open(mount, os.O_RDONLY)
    try:
        number = int(next(line.split()[1] for line in Path(f"/proc/self/fdinfo/{fd}").read_text().splitlines()
                          if line.startswith("mnt_id:")))
    finally:
        os.close(fd)
    m = gv.Mount(number, "fuse", "fixture", False)
    monkeypatch.setattr(gv, "mounts", lambda: {mount: m})
    monkeypatch.setattr(rc, "fingerprint", lambda local, comp, relative, recipe: [comp, relative, recipe])
    local = tmp_path / "pod"
    (local / "tmp").mkdir(parents=True)
    return local, gv.Volume(mount, m, "test-global")


def test_cold_warm_new_pod_and_incompatible_recipe(mounted):
    local, volume = mounted
    binary = local / "build/bin/server"
    binary.parent.mkdir(parents=True)
    binary.write_bytes(b"verified binary")
    binary.chmod(0o755)
    rc.save(local, volume, "llama", "build/bin", "sm80")
    shutil.rmtree(binary.parent)
    assert not rc.restore(local, volume, "llama", "build/bin", "sm90")
    assert rc.restore(local, volume, "llama", "build/bin", "sm80")
    assert binary.read_bytes() == b"verified binary"
    assert os.access(binary, os.X_OK)
    shutil.rmtree(binary.parent)
    assert rc.restore(local, volume, "llama", "build/bin", "sm80")
    assert len(list((volume.path / rc.DIRECTORY).iterdir())) == 2


def test_partial_and_corrupt_archive_are_not_used(mounted):
    local, volume = mounted
    target = local / "venv"
    target.mkdir()
    (target / "pkg").write_bytes(b"data")
    rc.save(local, volume, "python", "venv", "v1")
    cache = volume.path / rc.DIRECTORY
    archive = next(cache.glob("*.tar.gz"))
    data = archive.read_bytes()
    archive.write_bytes(b"x" * len(data))
    shutil.rmtree(target)
    assert not rc.restore(local, volume, "python", "venv", "v1")
    assert not target.exists()
    archive.write_bytes(data)
    next(cache.glob("*.json")).unlink()
    assert not rc.restore(local, volume, "python", "venv", "v1")
    assert not target.exists()


def test_writer_pin_and_existing_model_untouched(mounted, monkeypatch):
    local, volume = mounted
    model = volume.directory / "old.model"
    model.write_bytes(b"old weights")
    (local / "bin").mkdir()
    (local / "bin/server").write_bytes(b"binary")
    monkeypatch.setenv("AICC_RUNTIME_WRITER_POD", "another-pod")
    rc.save(local, volume, "llama", "bin", "v1")
    assert not list((volume.path / rc.DIRECTORY).iterdir())
    assert model.read_bytes() == b"old weights"


def test_venv_interpreter_symlink(mounted):
    local, volume = mounted
    venv = local / "venv"
    venv.mkdir()
    (venv / "python").symlink_to(sys.executable)
    rc.save(local, volume, "venv", "venv", "v1")
    shutil.rmtree(venv)
    assert rc.restore(local, volume, "venv", "venv", "v1")
    assert (venv / "python").resolve() == Path(sys.executable).resolve()
