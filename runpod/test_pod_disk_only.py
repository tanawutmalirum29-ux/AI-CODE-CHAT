"""Retired Volume paths cannot be entered by an installed RunPod process."""
from pathlib import Path
import hashlib
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import global_volume as gv
import model_sources
import runtime_cache


def test_installer_policy_ignores_old_account_and_storage_settings(tmp_path, monkeypatch):
    local = tmp_path / "pod"
    local.mkdir()
    volume = tmp_path / "old-global"
    volume.mkdir()
    original = volume / "keep"
    original.write_text("old data")
    for k, v in {"AICC_STORAGE": "global", "AICC_GLOBAL_VOLUME_ID": "old",
                 "AICC_VOLUME": str(volume), "RUNPOD_POD_ID": "testpod"}.items():
        monkeypatch.setenv(k, v)
    for k in ("AICC_POD_DISK_ONLY", "AICC_DIRECT_MODELS", "AICC_WORKSPACE_QR"):
        monkeypatch.setenv(k, "0")
    gv.force_pod_disk()
    # The absence of a key and the presence of a real attachment do not matter.
    monkeypatch.setattr(gv, "attachment", lambda *_: pytest.fail("network volume API called"))
    monkeypatch.setattr(gv, "mounts", lambda: {volume: gv.Mount(2, "fuse", "old", False)})
    disk = gv.connect(local)
    assert disk.mode == "ephemeral" and disk.directory is None
    assert gv.binding(disk) == {"mode": "ephemeral", "connected": False, "podId": "testpod"}
    gv.check_runtime(local, gv.binding(disk))
    with pytest.raises(RuntimeError):
        gv.check_runtime(local, {"mode": "global", "connected": True, "podId": "testpod"})
    with pytest.raises(ValueError):
        gv.connect(local, maintenance=True)
    assert original.read_text() == "old data" and list(volume.iterdir()) == [original]
    monkeypatch.setenv("AICC_STATUS", str(tmp_path / "missing-status"))
    assert runtime_cache.bound_volume(local) is None


def test_source_scan_never_enters_a_nested_or_explicit_volume(tmp_path, monkeypatch):
    root = tmp_path / "local"
    root.mkdir()
    network = root / "nested-volume"
    network.mkdir()
    blob = b"private remote weight"
    (network / "weight.gguf").write_bytes(blob)
    local_file = root / "local.gguf"
    local_file.write_bytes(b"local valid weight")
    asset = SimpleNamespace(size=len(blob), sha256=hashlib.sha256(blob).hexdigest())
    local_asset = SimpleNamespace(size=local_file.stat().st_size, sha256=hashlib.sha256(local_file.read_bytes()).hexdigest())
    monkeypatch.setenv("AICC_POD_DISK_ONLY", "1")
    monkeypatch.setattr(model_sources, "mounts", lambda: {network: gv.Mount(2, "fuse", "old", False)})
    sources = model_sources.Sources([root, network], [asset, local_asset])
    assert sources.find(asset) is None
    assert sources.find(local_asset) == local_file
    assert (network / "weight.gguf").read_bytes() == blob


def test_detect_volume_mount_added_after_scan(tmp_path, monkeypatch):
    root = tmp_path / "local"
    root.mkdir()
    folder = root / "cache"
    folder.mkdir()
    file = folder / "weight"
    file.write_bytes(b"data")
    asset = SimpleNamespace(size=4, sha256=hashlib.sha256(b"data").hexdigest())
    monkeypatch.setenv("AICC_POD_DISK_ONLY", "1")
    table = {}
    monkeypatch.setattr(model_sources, "mounts", lambda: table)
    sources = model_sources.Sources([root], [asset])
    sources.scan()
    table[folder] = gv.Mount(7, "nfs", "late", False)
    assert sources.find(asset) is None
