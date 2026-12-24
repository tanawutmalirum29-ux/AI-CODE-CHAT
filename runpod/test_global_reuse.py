"""Local mount stand-in, real model bytes, file descriptors and checksums."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
import hashlib
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from test_runtime_cache import mounted
import model_receipts as receipts
import storage
from bridge import resource_manager as resources

original_download = storage.http.download


@pytest.fixture
def models(mounted, monkeypatch):
    local, volume = mounted
    monkeypatch.delenv("AICC_DIRECT_MODELS", raising=False)
    monkeypatch.delenv("AICC_VERIFY_FULL", raising=False)
    monkeypatch.setenv("RUNPOD_POD_ID", "pod-one")
    monkeypatch.setenv("AICC_STATUS", str(local / "status.json"))
    monkeypatch.setattr(storage.http, "GIB", 1)
    groups, content = {}, {}
    for group in storage.selection("duo"):
        groups[group] = []
        for item in storage.catalog()[group]:
            data = (item.path.encode() + b"!") * 256
            asset = storage.http.Asset(item.path, len(data), hashlib.sha256(data).hexdigest(), item.url)
            content[asset.sha256] = data
            groups[group].append(asset)
            source = volume.directory / f"{asset.sha256}-{asset.size}.model"
            source.write_bytes(data)
    monkeypatch.setattr(storage.http, "image_asset", lambda: groups["image"][0])
    monkeypatch.setattr(storage.http, "download", lambda *_: pytest.fail("unexpected download"))
    return local, volume, groups, content


def run(local, volume, groups, profile="duo"):
    local.mkdir(exist_ok=True)
    report = storage.Report(local)
    report.path = local / "status.json"
    store = storage.Store(local, volume, report, groups)
    storage.prepare(store, profile, 0)
    return store, report.state["modelStats"]


def test_default_direct_has_zero_model_opens_across_pod_and_gpu(models, monkeypatch):
    local, volume, groups, content = models
    first, stats = run(local, volume, groups)
    assert stats["rechecked"] == 6 and stats["receiptHits"] == 0
    assert stats["verifiedBytes"] == sum(map(len, content.values()))
    assert all(not (local / a.path).exists() for rows in groups.values() for a in rows)
    other = local.parent / "second"
    monkeypatch.setenv("RUNPOD_POD_ID", "pod-two")
    monkeypatch.setenv("GPU_INDEX", "1")
    monkeypatch.setenv("AICC_STATUS", str(other / "status.json"))
    opened, original = [], Path.open
    def track(path, *args, **kwargs):
        if path.parent == volume.directory:
            opened.append(path)
        return original(path, *args, **kwargs)
    monkeypatch.setattr(Path, "open", track)
    second, stats = run(other, volume, groups)
    assert not opened
    assert stats["mode"] == "direct" and stats["skipped"] == stats["receiptHits"] == 6
    assert stats["verifiedBytes"] == stats["copiedBytes"] == stats["downloadedBytes"] == 0
    assert second.direct_models == first.direct_models
    for rows in groups.values():
        for a in rows:
            link = storage.model_path(other, a)
            assert link.is_symlink() and link.resolve().parent == volume.directory
    config = storage.comfy_paths(other, second.report.state)
    alias = Path(json.loads(Path(config).read_text())["aicc"]["checkpoints"]) / storage.http.CHECKPOINT
    asset = groups["image"][0]
    assert alias == storage.model_path(other, asset)
    monkeypatch.setenv("AICC_LOCAL_ROOT", str(other))
    monkeypatch.setenv("AICC_COMFY_MODEL_PATHS", config)
    assert resources.model_resource_info(SimpleNamespace(checkpoint=storage.http.CHECKPOINT))["sizeBytes"] == asset.size
    monkeypatch.setenv("AICC_VERIFY_FULL", "1")
    _, forced = run(other, volume, groups)
    assert forced["rechecked"] == 6 and forced["skipped"] == 0
    assert forced["verifiedBytes"] == sum(map(len, content.values()))


def test_same_length_damage_repaired_once_and_prior_replica_preserved(models, monkeypatch):
    local, volume, groups, content = models
    first, _ = run(local, volume, groups)
    asset = groups["image"][0]
    bad = first.canonical(asset)
    old_time = bad.stat().st_mtime_ns
    bad.write_bytes(b"!" * asset.size)
    os.utime(bad, ns=(old_time, old_time))
    with pytest.raises(RuntimeError, match="changed"):
        storage.model_path(local, asset)
    local_copy = local / asset.path
    local_copy.parent.mkdir(parents=True)
    local_copy.write_bytes(content[asset.sha256])
    repaired, stats = run(local, volume, groups)
    assert stats["rechecked"] == 1 and stats["skipped"] == 5 and stats["downloadedBytes"] == 0
    assert local_copy.read_bytes() == content[asset.sha256] == storage.model_path(local, asset).read_bytes()
    assert bad.read_bytes() == b"!" * asset.size
    assert run(local, volume, groups)[1]["verifiedBytes"] == 0
    assert repaired.direct_models[asset.path]["object"] != bad.name


def test_interrupted_receipt_corruption_rename_fallback_and_late_mutation(models, monkeypatch):
    local, volume, groups, _ = models
    store, _ = run(local, volume, groups)
    asset = groups["qwen4"][0]
    source = store.canonical(asset)
    record = store.direct_models[asset.path]
    path = volume.path / receipts.DIRECTORY / receipts.identity(record)
    path.write_bytes(b'{"unfinished":')
    assert not receipts.valid(volume, record)
    real = os.replace
    def no_rename(src, dst, **options):
        if options.get("dst_dir_fd") is not None:
            raise OSError("no object rename")
        real(src, dst, **options)
    monkeypatch.setattr(os, "replace", no_rename)
    assert run(local, volume, groups)[1]["rechecked"] == 1
    assert run(local, volume, groups)[1]["rechecked"] == 0
    verify = storage.http.verified
    def mutate(p, *args):
        result = verify(p, *args)
        if p == source:
            p.write_bytes(b"x" * asset.size)
        return result
    monkeypatch.setattr(storage.http, "verified", mutate)
    monkeypatch.setenv("AICC_VERIFY_FULL", "1")
    with pytest.raises(RuntimeError, match="changed"):
        run(local, volume, groups)
    monkeypatch.delenv("AICC_VERIFY_FULL")
    assert not receipts.valid(volume, receipts.metadata(volume, source, asset))


def test_parallel_installers_share_verified_receipts(models, monkeypatch):
    local, volume, groups, _ = models
    # Separate Pods do not share the /tmp lock.
    monkeypatch.setattr(storage, "model_lock", lambda _: nullcontext())
    with ThreadPoolExecutor(4) as pool:
        runs = list(pool.map(lambda i: run(local.parent / f"pod-{i}", volume, groups), range(4)))
    assert sum(stats["rechecked"] for _, stats in runs) == 6
    assert all(store.direct_models == runs[0][0].direct_models for store, _ in runs)
    assert len(list((volume.path / receipts.DIRECTORY).glob("*.json"))) == 6


def test_partial_download_resume_and_only_one_repair(models, monkeypatch):
    local, volume, groups, content = models
    first, _ = run(local, volume, groups)
    a = groups["qwen4"][0]
    first.canonical(a).write_bytes(b"incomplete")
    data = content[a.sha256]
    calls = []
    def transfer(part, token, progress, asset):
        assert asset == a
        offset = storage.http.length(part)
        calls.append(offset)
        progress("download", offset)
        with part.open("ab") as out:
            out.write(data[offset:] if offset else data[:111])
            progress("download", out.tell())
        if not offset:
            raise KeyboardInterrupt
    # Unpatch the origin denial only for the in-process transfer fixture.
    monkeypatch.setattr(storage.http, "download", original_download)
    monkeypatch.setattr(storage.http, "transfer", transfer)
    with pytest.raises(KeyboardInterrupt):
        run(local, volume, groups)
    _, stats = run(local, volume, groups)
    assert calls == [0, 111]
    assert stats["downloadedBytes"] == len(data)-111 and stats["skipped"] == 5
    assert storage.model_path(local, a).read_bytes() == data
    assert not storage.staging(local, a).exists()
    assert not (local / a.path).exists()
    assert first.canonical(a).read_bytes() == b"incomplete"
    assert run(local, volume, groups)[1]["skipped"] == 6




def test_explicit_replica_and_untrusted_metadata(models, monkeypatch):
    local, volume, groups, content = models
    run(local, volume, groups)
    monkeypatch.setenv("AICC_DIRECT_MODELS", "0")
    store, stats = run(local, volume, groups)
    assert not store.direct_models and stats["copiedBytes"] == sum(map(len, content.values()))
    assert storage.comfy_paths(local, store.report.state) == ""
    for rows in groups.values():
        for a in rows:
            assert storage.model_path(local, a).read_bytes() == content[a.sha256]
    assert run(local, volume, groups)[1]["verifiedBytes"] == 0
    assert not receipts.reusable({"mtime": 0, "ctime": 0})
    assert receipts.reusable({"mtime": 1700000000 * 10**9, "ctime": 1700000000 * 10**9})


def test_duo_disk_budget_for_real_manifest_on_50_gib(tmp_path, monkeypatch):
    gib = 2**30
    monkeypatch.setattr(storage.shutil, "disk_usage", lambda _: SimpleNamespace(free=50*gib))
    groups = storage.catalog()
    models = storage.selection("duo")
    digests = {a.sha256 for g in models for a in groups[g]}
    assert len(digests) == 6
    with pytest.raises(RuntimeError, match="Pod"):
        storage.check_capacity(tmp_path, models, groups, 18*gib)
    ready = storage.check_capacity(tmp_path, models, groups, 18*gib, direct=True, direct_digests=digests)
    assert ready["required"] == 18*gib and not ready["staging"] and not ready["replicas"]
    cold = storage.check_capacity(tmp_path, models, groups, 18*gib, direct=True)
    assert cold["staging"] == groups["image"][0].size
    assert cold["required"] == groups["image"][0].size + 2*gib < 29*gib


def test_process_probe_scope(tmp_path, monkeypatch):
    (tmp_path / "runpod").mkdir()
    monkeypatch.setenv("AICC_RUN_ID", "test-1")
    monkeypatch.setenv("AICC_LOCAL_ROOT", str(tmp_path))
    calls = []
    def probe(*args):
        calls.append(args)
        return {"cudaKernelReady": True}
    monkeypatch.setattr(resources, "probe_torch", probe)
    for index in ["0", "0", "1"]:
        resources.startup_torch(sys.executable, index)
    assert len(calls) == 2
    monkeypatch.setenv("AICC_RUN_ID", "test-2")
    resources.startup_torch(sys.executable, "1")
    assert len(calls) == 3


def test_object_mount_whole_second_clock_and_no_posix_lock_or_rename(models, monkeypatch):
    local, volume, groups, _ = models
    metadata = receipts.metadata
    def seconds(*args):
        record = metadata(*args)
        for field in ("mtime", "ctime"):
            record[field] = record[field] // 10**9 * 10**9
        return record
    monkeypatch.setattr(receipts, "metadata", seconds)
    now = receipts.time.time_ns() + 2*10**9
    monkeypatch.setattr(receipts.time, "time_ns", lambda: now)
    monkeypatch.setattr(storage, "model_lock", lambda _: nullcontext())
    def unsupported(*args):
        raise OSError("unsupported")
    monkeypatch.setattr(receipts.fcntl, "flock", unsupported)
    replace = os.replace
    def no_object_rename(src, dst, **kwargs):
        if kwargs.get("dst_dir_fd") is not None:
            raise OSError("unsupported")
        replace(src, dst, **kwargs)
    monkeypatch.setattr(os, "replace", no_object_rename)
    with ThreadPoolExecutor(3) as pool:
        rows = list(pool.map(lambda n: run(local.parent / f"mount-{n}", volume, groups), range(3)))
    assert all(s.direct_models == rows[0][0].direct_models for s, _ in rows)
    assert run(local, volume, groups)[1]["skipped"] == 6
    source = rows[0][0].canonical(groups["image"][0])
    changed = source.stat().st_mtime_ns - 2*10**9
    os.utime(source, ns=(changed, changed))
    _, stats = run(local, volume, groups)
    assert stats["rechecked"] == 1 and stats["skipped"] == 5


def test_migrate_v1_duo_qwen_duo_and_reject_changed_ctime(models):
    local, volume, groups, _ = models
    directory = volume.path / receipts.DIRECTORY
    directory.mkdir(exist_ok=True)
    for asset in groups["qwen4"]:
        source = volume.directory / f"{asset.sha256}-{asset.size}.model"
        os.utime(source, ns=(1700000000000000001,)*2)
        record = receipts.metadata(volume, source, asset)
        v1 = {k:v for k,v in record.items() if k not in ("ctime","schema")}
        import time
        time.sleep(.01)
        (directory / receipts.identity(v1)).write_text(json.dumps(v1))
    assert run(local, volume, groups)[1]["rechecked"] == 2
    assert (directory / receipts.identity(record)).exists()
    for name in ("qwen4", "duo", "duo"):
        assert run(local, volume, groups, name)[1]["verifiedBytes"] == 0
    # Replacing even one object while restoring its mtime invalidates both proofs.
    time.sleep(.01)
    source.write_bytes(source.read_bytes())
    os.utime(source, ns=(record["mtime"],)*2)
    assert run(local, volume, groups)[1]["verifiedBytes"] == asset.size
