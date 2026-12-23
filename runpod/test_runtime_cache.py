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
    assert not (volume.path / rc.DIRECTORY).exists()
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


def test_direct_gguf_receipt_and_mutation(mounted, monkeypatch):
    import storage
    import model_receipts
    from qwen_download import Asset

    local, volume = mounted
    content = b"pinned weights"
    sha = hashlib.sha256(content).hexdigest()
    asset = Asset("models/qwen-00001-of-00002.gguf", len(content), sha, "https://example.test/model")
    groups = {"qwen4": [asset]}
    source = volume.directory / f"{sha}-{len(content)}.model"
    source.write_bytes(content)
    os.utime(source, ns=(1234567891234567890, 1234567891234567890))
    monkeypatch.setenv("AICC_DIRECT_MODELS", "1")
    monkeypatch.setenv("RUNPOD_POD_ID", "testpod")
    monkeypatch.setenv("AICC_STATUS", str(local / "status.json"))
    monkeypatch.setattr(storage.http, "GIB", 1)
    monkeypatch.setattr(storage.http, "download", lambda *_: pytest.fail("unexpected download"))
    first = storage.Store(local, volume, storage.Report(local), groups)
    storage.prepare(first, "qwen4", 0)
    alias = storage.model_path(local, asset)
    assert alias.is_symlink() and alias.read_bytes() == content
    assert not (local / asset.path).exists()
    assert model_receipts.valid(volume, model_receipts.metadata(volume, source, asset))
    second = local.parent / "new-pod"
    second.mkdir()
    monkeypatch.setenv("AICC_STATUS", str(second / "status.json"))
    original = storage.http.verified
    monkeypatch.setattr(storage.http, "verified", lambda *_: pytest.fail("unnecessary full hash"))
    store = storage.Store(second, volume, storage.Report(second), groups)
    storage.prepare(store, "qwen4", 0)
    assert storage.model_path(second, asset).resolve() == source
    monkeypatch.setattr(storage.http, "verified", original)
    os.utime(source, ns=(1234567891234567891, 1234567891234567891))
    assert not model_receipts.valid(volume, model_receipts.metadata(volume, source, asset))
    with pytest.raises(RuntimeError, match="changed"):
        storage.model_path(second, asset)


def test_newest_valid_generation_and_fallback_after_corruption(mounted,monkeypatch):
    local, volume = mounted
    target = local / "runtime"
    target.mkdir()
    (target/"data").write_bytes(b"original")
    rc.save(local,volume,"engine","runtime","v1")
    monkeypatch.setenv("AICC_RUNTIME_CACHE","refresh")
    (target/"data").write_bytes(b"current")
    rc.save(local,volume,"engine","runtime","v1")
    monkeypatch.delenv("AICC_RUNTIME_CACHE")
    shutil.rmtree(target)
    assert rc.restore(local,volume,"engine","runtime","v1")
    assert (target/"data").read_bytes() == b"current"
    cache = volume.path / rc.DIRECTORY
    records = sorted([json.loads(p.read_text()) for p in cache.glob("*.json")],key=lambda r:r["created_ns"])
    archive = cache/records[-1]["archive"]
    archive.write_bytes(b"x"*archive.stat().st_size)
    shutil.rmtree(target)
    assert rc.restore(local,volume,"engine","runtime","v1")
    assert (target/"data").read_bytes() == b"original"
    rc.save(local,volume,"engine","runtime","v1")
    assert len(list(cache.glob("*.json"))) == 2


def test_cache_status_preserves_probe_result(mounted):
    local, _ = mounted
    (local/"runpod").mkdir()
    rc.status(local,"engine","HIT")
    rc.status(local,"engine","LOCAL")
    rc.status(local,"code","MISS")
    assert json.loads((local/"runpod/runtime-status.json").read_text()) == {"engine":"HIT","code":"MISS"}
