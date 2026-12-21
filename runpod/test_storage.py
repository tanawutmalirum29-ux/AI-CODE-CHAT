"""Exercise installer/cache contracts without a paid Pod, real GPU or provider token."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import storage
from qwen_download import Asset

DATA = b"model-weight" * 1024


@pytest.fixture
def models(monkeypatch):
    calls = []

    class Origin(BaseHTTPRequestHandler):
        def do_GET(self):
            offset = int(self.headers["Range"][6:-1])
            calls.append((self.path, offset))
            assert not self.headers.get("Authorization")
            content = DATA + self.path.encode()
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {offset}-{len(content)-1}/{len(content)}")
            self.send_header("Content-Length", str(len(content)-offset))
            self.end_headers()
            self.wfile.write(content[offset:] if offset else content[:109])

    with ThreadingHTTPServer(("127.0.0.1", 0), Origin) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def asset(name):
            data = DATA + b"/" + name.encode()
            return Asset("models/" + name, len(data), hashlib.sha256(data).hexdigest(),
                         f"http://127.0.0.1:{server.server_port}/{name}")

        monkeypatch.setattr(storage, "catalog", lambda: {"one": [asset("a")], "two": [asset("a"), asset("b")]})
        monkeypatch.setattr(storage.http.time, "sleep", lambda n: None)
        monkeypatch.setattr(storage.http, "GIB", 1)
        try:
            yield calls
        finally:
            server.shutdown()
            thread.join()


def run(root, cache=None, profile="one", mode="global", writer=True, other=0):
    root.mkdir(exist_ok=True)
    report = storage.Report(root)
    store = storage.Store(root, mode if cache else "ephemeral", cache, report, writer, other)
    storage.prepare(store, profile, 0, "fake-hf-token")
    assert (root / "models/a").read_bytes() == DATA + b"/a"
    assert "fake-hf-token" not in report.path.read_text()
    return store


def test_mount_detection():
    local, workspace, glob = map(Path, ("/opt/aicc", "/workspace", "/workspace-global"))
    table = {Path("/"): ("overlay", "overlay"), workspace: ("ext4", "/dev/disk")}
    assert storage.detect(local, table) == ("ephemeral", None)
    table[workspace] = ("nfs4", "net")
    assert storage.detect(local, table) == ("network", workspace)
    table[glob] = ("fuse", "global")
    assert storage.detect(local, table) == ("global", glob)
    assert storage.detect(local, table, "network") == ("network", workspace)
    assert storage.detect(local, table, "ephemeral") == ("ephemeral", None)
    table[workspace] = ("fuse.s3fs", "bucket")
    assert storage.detect(local, table) == ("global", workspace)
    table[Path("/custom")] = ("fuse", "unknown")
    assert storage.detect(local, table, "global", "/custom") == ("global", Path("/custom"))
    for path in ("/", "/missing", "/opt/aicc"):
        with pytest.raises(ValueError):
            storage.detect(local, table, "global", path)


def test_disconnect_then_ephemeral_repeat_and_switch(tmp_path, models):
    root = tmp_path / "pod"
    run(root)
    run(root)
    assert models == [("/a", 0), ("/a", 109)]
    run(root, profile="two")
    assert models[2:] == [("/b", 0), ("/b", 109)]


def test_new_pod_partial_then_full_then_corrupt(tmp_path, models):
    cache = tmp_path / "mount"
    cache.mkdir()
    directory = run(tmp_path / "a", cache).directory
    first = next(directory.glob("*.model"))
    shutil.rmtree(tmp_path / "a")
    run(tmp_path / "b", cache, "two")
    assert len(models) == 4
    assert all(p.suffix in (".model", ".json") for p in directory.iterdir())
    run(tmp_path / "c", cache, "two", writer=False)
    assert len(models) == 4
    first.write_bytes(b"x" * first.stat().st_size)
    run(tmp_path / "d", cache, "two")
    assert len(models) == 6 and models[-1] == ("/a", 109)
    assert first.read_bytes().startswith(b"x")
    run(tmp_path / "e", cache, "two")
    assert len(models) == 6


def test_network_legacy(tmp_path, models):
    cache = tmp_path / "mount"
    (cache / "models").mkdir(parents=True)
    (cache / "models/a").write_bytes(DATA + b"/a")
    run(tmp_path / "pod", cache, mode="network")
    assert not models and not (cache / "aicc-models-v1").exists()


@pytest.mark.parametrize("writer,other", [(False, 0), (True, None), (True, storage.LIMIT-1)])
def test_no_unapproved_writes(tmp_path, models, writer, other):
    cache = tmp_path / "mount"
    cache.mkdir()
    run(tmp_path / "pod", cache, writer=writer, other=other)
    assert list(cache.iterdir()) == []


def test_stale_listing_keeps_budget(tmp_path, models, monkeypatch):
    cache = tmp_path / "mount"
    cache.mkdir()
    pod = tmp_path / "pod"
    before = run(pod, cache)
    monkeypatch.setattr(Path, "iterdir", lambda p: iter(()))
    after = run(pod, cache)
    assert before.remaining == after.remaining < storage.LIMIT
    assert len(list(before.directory.glob("*.model"))) == 1


def test_disk_full_before_network(tmp_path, models, monkeypatch):
    monkeypatch.setattr(shutil, "disk_usage", lambda p: shutil._ntuple_diskusage(1, 1, 0))
    with pytest.raises(RuntimeError, match="พื้นที่"):
        run(tmp_path / "pod")
    assert not models


def test_pods_read_concurrently_without_locks(tmp_path, models):
    cache = tmp_path / "mount"
    cache.mkdir()
    directory = run(tmp_path / "a", cache).directory
    snapshot = list(directory.iterdir())
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(lambda n: run(tmp_path / str(n), cache, writer=False), range(3)))
    assert len(models) == 2 and snapshot == list(directory.iterdir())


def test_catalog_matches_ollama_and_deduplicates():
    catalog = storage.catalog()
    for name in ("14", "32", "vl"):
        native = json.loads((HERE / f"manifests/{name}.json").read_text())["manifest"]
        assert {(item["digest"][7:], item["size"]) for item in [native["config"], *native["layers"]]} == {
            (item.sha256, item.size) for item in catalog[name]}
    sizes = {a.sha256:a.size for group in catalog.values() for a in group}
    assert sum(sizes.values()) < storage.LIMIT
    assert sum(sizes.values()) < sum(a.size for group in catalog.values() for a in group)


def test_streamed_installer_all_profiles_and_legacy(tmp_path):
    # Redirect git and curl to a disposable copy of these exact sources.
    repo, local = tmp_path / "repo", tmp_path / "pod"
    shutil.copytree(HERE, repo / "runpod", ignore=shutil.ignore_patterns(".env", "__pycache__", "*.pyc"))
    for args in (["init", "-b", "main"], ["add", "."],
                 ["-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-m", "fixture"]):
        subprocess.run(["git", "-C", repo, *args], check=True)
    curl = tmp_path / "curl"
    curl.write_text('#!/bin/bash\ncp "$FIXTURE/runpod/${4##*/}" "$6"\n')
    curl.chmod(0o700)
    env = dict(os.environ, AICC_PLAN="1", AICC_LOCAL_ROOT=str(local), AICC_STORAGE="ephemeral",
               FIXTURE=str(repo), PATH=f"{tmp_path}:{os.environ['PATH']}",
               GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0=f"url.{repo}.insteadOf",
               GIT_CONFIG_VALUE_0="https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git")
    for model, script in [("14","qwen3-14b-abliterated"),("32","qwen3-32b-abliterated"),
                          ("vl","qwen3-vl-8b-abliterated"),("image","bootstrap"),("combo","install-image-and-vl"),
                          ("hyperswap","hyperswap-1a"),("wan","install-wan-video-model"),("video","install")]:
        output = subprocess.check_output(["bash"], input=(HERE / (script+".sh")).read_bytes(),
                                         env={**env,"AICC_MODEL":"video"})
        assert f"{model} ephemeral - ".encode() in output and b"MODEL READY" not in output


@pytest.mark.parametrize("ignore_range", [True, False])
def test_parallel_resume_and_range_fallback(tmp_path, monkeypatch, ignore_range):
    starts = []

    class Origin(BaseHTTPRequestHandler):
        def do_GET(self):
            span = self.headers["Range"][6:].split("-")
            start, end = int(span[0]), int(span[1] or len(DATA)-1)
            starts.append(start)
            if ignore_range:
                start, end = 0, len(DATA)-1
                self.send_response(200)
            else:
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{len(DATA)}")
            self.send_header("Content-Length", str(end-start+1))
            self.end_headers()
            self.wfile.write(DATA[start:end+1])

    monkeypatch.setattr(storage.http, "PARALLEL_MIN", 1)
    monkeypatch.setattr(storage.http, "GIB", 1)
    monkeypatch.setenv("AICC_DOWNLOAD_WORKERS", "4")
    target = tmp_path / "asset"
    target.with_suffix(".part").write_bytes(DATA[:128])
    with ThreadingHTTPServer(("127.0.0.1", 0), Origin) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        asset = Asset("asset", len(DATA), hashlib.sha256(DATA).hexdigest(), f"http://127.0.0.1:{server.server_port}/data")
        try:
            storage.http.download(target, "", lambda *_: None, asset)
        finally:
            server.shutdown()
    assert target.read_bytes() == DATA
    assert min(starts) == 128
    if not ignore_range:
        assert len(starts) == 4
    assert not list(tmp_path.glob("*.ranges"))


def test_inference_gate_requires_valid_image_and_video(monkeypatch):
    from io import BytesIO
    from PIL import Image
    import base64
    import httpx
    import verify_media
    buf = BytesIO()
    Image.new("RGB", (512, 512)).save(buf, "PNG")
    monkeypatch.setattr(verify_media.time, "sleep", lambda n: None)
    image = buf.getvalue()
    clip = b"\0\0\0 ftyp"

    def serve(request):
        assert request.headers["Authorization"] == "Bearer test"
        if request.url.path == "/v1/images/generations":
            return httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(image).decode()}]})
        if request.url.path == "/v1/videos":
            assert b"wan-2.2-ti2v-5b" in request.content
            return httpx.Response(202, json={"status": "queued", "id":"video"})
        if request.url.path == "/v1/videos/video":
            return httpx.Response(200, json={"status":"completed"})
        assert request.url.path == "/v1/videos/video/content"
        return httpx.Response(200, content=clip)

    with httpx.Client(base_url="http://localhost/v1", transport=httpx.MockTransport(serve),
                      headers={"Authorization":"Bearer test"}) as client:
        verify_media.verify(client, True)
        clip = b""
        with pytest.raises(RuntimeError):
            verify_media.verify(client, True)
        image = b"invalid"
        with pytest.raises(OSError):
            verify_media.verify(client, False)


def test_profile_switch_stops_only_owned_chat(tmp_path):
    import pod_runtime
    folder = tmp_path / "runpod/chat-gateway"
    folder.mkdir(parents=True)
    script = folder / "pod_chat.py"
    script.write_text("import time; time.sleep(90)")
    pid = folder / "server.pid"
    for root in (tmp_path / "other", tmp_path):
        proc = subprocess.Popen([sys.executable, script], env={**os.environ, "AICC_LOCAL_ROOT": str(root)})
        try:
            pid.write_text(str(proc.pid))
            pod_runtime.stop_local(folder.parent)
            if root == tmp_path:
                assert proc.wait(timeout=3) == -15
            else:
                assert proc.poll() is None
        finally:
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=3)


def test_network_import_mount_is_separate():
    local, network, volume = map(Path, ("/opt/aicc", "/workspace", "/workspace-global"))
    table = {network: ("nfs4", "network"), volume: ("fuse", "global")}
    assert storage.import_mount(local, table, "global", volume) == network
    assert storage.import_mount(local, table, "global", volume, "off") is None
    assert storage.import_mount(local, table, "ephemeral", None) is None
    with pytest.raises(ValueError):
        storage.import_mount(local, table, "global", volume, str(volume))
    table[network] = ("overlay", "overlay")
    assert storage.import_mount(local, table, "global", volume) is None
    assert storage.import_mount(local, table, "global", volume, str(network)) == network


@pytest.mark.parametrize("writer", [False, True])
def test_import_legacy_only_matching_weights(tmp_path, models, writer):
    network, volume, root = [tmp_path / name for name in ("network", "global", "pod")]
    for folder in (network, volume, root):
        folder.mkdir()
    (network / "models").mkdir()
    (network / "models/a").write_bytes(DATA+b"/a")
    (network / "models/b").write_bytes(DATA+b"/x")
    (network / ".env").write_text("private user data")
    before = {p:p.read_bytes() for p in network.rglob("*") if p.is_file()}
    store = storage.Store(root, "global", volume, storage.Report(root), writer, 0, network)
    storage.prepare(store, "two", 0)
    assert models == [("/b", 0), ("/b", 109)]
    assert {p:p.read_bytes() for p in network.rglob("*") if p.is_file()} == before
    assert (root / "models/a").read_bytes() == DATA+b"/a"
    assert not (root / ".env").exists()
    if writer:
        run(tmp_path / "replacement", volume, "two", writer=False)
        assert len(models) == 2
        assert {p.read_bytes() for p in volume.rglob("*.model")} == {DATA+b"/a", DATA+b"/b"}
    else:
        assert list(volume.iterdir()) == []


def test_reinstall_skips_exited_gateway_before_reading_environ(tmp_path, monkeypatch):
    import pod_runtime
    folder = tmp_path / "runpod/chat-gateway"
    folder.mkdir(parents=True)
    gateway = subprocess.Popen([sys.executable, "-c", "pass"])
    try:
        # Keep a real zombie until the test reaps it, like a Pod without an init.
        os.waitid(os.P_PID, gateway.pid, os.WEXITED | os.WNOWAIT)
        (folder / "server.pid").write_text(str(gateway.pid))
        original = Path.read_bytes

        def read_bytes(path):
            if path == Path(f"/proc/{gateway.pid}/environ"):
                raise AssertionError("Do not inspect an exited child")
            return original(path)

        monkeypatch.setattr(Path, "read_bytes", read_bytes)
        pod_runtime.stop_local(folder.parent)
    finally:
        gateway.wait(timeout=5)
