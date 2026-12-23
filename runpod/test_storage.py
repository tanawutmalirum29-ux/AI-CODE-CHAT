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
import global_volume as gv
from qwen_download import Asset

DATA = b"model-weight" * 1024
GLOBAL_A = "cmxxeunli000007kx7du8h9ye"
GLOBAL_B = "gsb_team-Blue7"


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


@pytest.fixture
def volume(tmp_path, monkeypatch):
    # Synthetic control plane + mountinfo. Actual file descriptors, probe and data IO on a local FS.
    mount = tmp_path / "custom mount"
    mount.mkdir()
    fd = os.open(mount, os.O_RDONLY)
    try:
        number = int(next(line.split()[1] for line in Path(f"/proc/self/fdinfo/{fd}").read_text().splitlines()
                          if line.startswith("mnt_id:")))
    finally:
        os.close(fd)
    table = {mount: gv.Mount(number, "fuse", "fixture", False)}
    monkeypatch.setattr(gv, "mounts", lambda: table)
    monkeypatch.setenv("RUNPOD_POD_ID", "testpod")
    monkeypatch.setenv("RUNPOD_API_KEY", "secret-key")
    def request(host, route, key):
        assert (host, route, key) == ("api.runpod.io", "/v2/pods/testpod", "secret-key")
        return json.dumps({"id": "testpod", "env": {"secret": "must-not-log"},
                           "mounts": {"global": [{"volumeId": GLOBAL_A, "path": str(mount)}]}})
    monkeypatch.setattr(gv.pod_ports, "request", request)
    return gv.connect(tmp_path / "pod")


def run(root, volume, profile="one"):
    root.mkdir(exist_ok=True)
    report = storage.Report(root)
    store = storage.Store(root, volume, report)
    storage.prepare(store, profile, 0, "fake-hf-token")
    assert (root / "models/a").read_bytes() == DATA + b"/a"
    assert all(secret not in report.path.read_text() for secret in ("fake-hf-token", "secret-key", "must-not-log"))
    return store


def test_mount_detection(tmp_path, monkeypatch):
    local, workspace, glob = [tmp_path / x for x in ("local", "workspace", "workspace-global")]
    spec = {"global": [{"volumeId": GLOBAL_A, "path": str(glob)}], "network": [{"path": str(workspace)}]}
    table = {workspace: gv.Mount(1, "nfs4", "net", False)}
    glob.mkdir()
    with pytest.raises(ValueError):
        gv.select(local, spec, table, {})
    assert not (glob / gv.DIRECTORY).exists()
    for fs, ro in [("tmpfs", False), ("fuse", True), ("overlay", False), ("nfs4", False)]:
        table[glob] = gv.Mount(2, fs, "fake", ro)
        with pytest.raises(ValueError):
            gv.select(local, spec, table, {})
    table[glob] = gv.Mount(2, "fuse", "unknown", False)
    assert gv.select(local, spec, table, {}).networks == (workspace,)
    for env in [{"AICC_VOLUME": str(workspace)}, {"AICC_STORAGE": "network"}]:
        with pytest.raises(ValueError):
            gv.select(local, spec, table, env)
    for invalid in ({}, {"global": []}, {"global": [{"volumeId": "bad/id", "path": str(glob)}]}):
        with pytest.raises(ValueError):
            gv.select(local, invalid, table, {})
    del spec["global"][0]["path"]
    with pytest.raises(ValueError):
        gv.select(local, spec, table, {})
    table[glob] = gv.Mount(-1, "fuse", GLOBAL_A, False)
    assert gv.select(local, spec, table, {}).path == glob
    monkeypatch.setattr(gv, "mounts", lambda: table)
    with pytest.raises(RuntimeError, match="mount ID"):
        gv.select(local, spec, table, {}).probe()
    assert not (glob / gv.DIRECTORY).exists()


def test_api_failure_never_accepts_directory(tmp_path, monkeypatch):
    root = tmp_path / "workspace-global"
    root.mkdir()
    monkeypatch.setenv("RUNPOD_POD_ID", "testpod")
    monkeypatch.setenv("RUNPOD_API_KEY", "secret")
    monkeypatch.setenv("AICC_VOLUME", str(root))
    for body in (b'{"id":"other","mounts":{}}', b'{"id":"testpod","mounts":{}}', b'secret'):
        monkeypatch.setattr(gv.pod_ports, "request", lambda *a: body)
        with pytest.raises((ValueError, RuntimeError)) as error:
            gv.connect(tmp_path / "local")
        assert "secret" not in str(error.value)
        assert not list(root.iterdir())


def test_disconnect_and_probe_failure_before_origin(tmp_path, models, volume, monkeypatch):
    assert not list(volume.directory.iterdir())
    with monkeypatch.context() as m:
        m.setattr(gv.Volume, "create", lambda *_: (_ for _ in ()).throw(PermissionError()))
        with pytest.raises(PermissionError):
            volume.probe()
    gv.mounts().clear()
    with pytest.raises(RuntimeError, match="mount"):
        run(tmp_path / "pod", volume)
    assert not models


def test_new_pod_partial_then_full_then_corrupt(tmp_path, models, volume):
    directory = run(tmp_path / "a", volume).directory
    first = next(directory.glob("*.model"))
    shutil.rmtree(tmp_path / "a")
    run(tmp_path / "b", volume, "two")
    assert models == [("/a", 0), ("/a", 109), ("/b", 0), ("/b", 109)]
    other = run(tmp_path / "c", volume, "two")
    assert other.report.state["reused"] == ["two"] and len(models) == 4
    first.write_bytes(b"x" * first.stat().st_size)
    run(tmp_path / "d", volume, "two")
    assert len(models) == 6 and models[-1] == ("/a", 109)
    assert first.read_bytes().startswith(b"x")
    run(tmp_path / "e", volume, "two")
    assert len(models) == 6


def test_local_repair_and_post_write_readback(tmp_path, models, volume, monkeypatch):
    root = tmp_path / "pod"
    verify = storage.http.verified
    with monkeypatch.context() as m:
        m.setattr(storage.http, "verified", lambda path, *args:
                  False if path.parent == volume.directory else verify(path, *args))
        with pytest.raises(OSError, match="SHA-256"):
            run(root, volume)
    assert json.loads((root / "runpod/install.json").read_text())["verified"] == []
    first = next(volume.directory.glob("*.model"))
    first.write_bytes(b"short")
    run(root, volume)
    run(tmp_path / "other", volume)
    assert len(models) == 2 and first.read_bytes() == b"short"


@pytest.mark.parametrize("key,value", [("AICC_WRITER_POD", "other"), ("AICC_MAX_BYTES", "1")])
def test_no_local_fallback(tmp_path, models, volume, monkeypatch, key, value):
    monkeypatch.setenv(key, value)
    with pytest.raises(RuntimeError):
        run(tmp_path / "pod", volume)
    assert not models and not list(volume.directory.iterdir())


def test_stale_listing_does_not_duplicate(tmp_path, models, volume, monkeypatch):
    run(tmp_path / "pod", volume)
    monkeypatch.setattr(Path, "iterdir", lambda p: iter(()))
    after = run(tmp_path / "replacement", volume)
    assert len(models) == 2 and after.used == len(DATA) + 2


def test_disk_full_before_network(tmp_path, models, volume, monkeypatch):
    monkeypatch.setattr(shutil, "disk_usage", lambda p: shutil._ntuple_diskusage(1, 1, 0))
    with pytest.raises(RuntimeError, match="พื้นที่"):
        run(tmp_path / "pod", volume)
    assert not models


def test_concurrent_install_and_reuse(tmp_path, models, volume):
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(lambda n: run(tmp_path / str(n), volume, "one" if n % 2 else "two"), range(4)))
    assert len(models) == 4 and len(list(volume.directory.iterdir())) == 2


@pytest.mark.parametrize("folder", [".cache/huggingface/hub/models--a/blobs", ".cache/modelscope/hub",
                                    ".ollama/models/blobs", "ComfyUI/models/vae", "coder/models"])
def test_migrate_no_download_no_delete(tmp_path, volume, models, monkeypatch, folder):
    old = tmp_path / "old" / folder
    old.mkdir(parents=True)
    monkeypatch.setenv("AICC_ORIGINAL_HOME", str(tmp_path / "old"))
    (old / "a").write_bytes(DATA+b"/a")
    (old / "b").write_bytes(DATA+b"/x")
    (old / ".env").write_bytes(b"private")
    (old / "link").symlink_to(old / "a")
    before = {p:p.read_bytes() for p in old.iterdir()}
    for i in range(2):
        store = storage.Store(tmp_path, volume, storage.Report(tmp_path))
        store.audit(migrate=True)
        assert store.report.state["verified"] == ["one"]
        assert [p.read_bytes() for p in volume.directory.iterdir()] == [DATA+b"/a"]
    assert {p:p.read_bytes() for p in old.iterdir()} == before
    run(tmp_path / "new", volume)
    assert not models


def test_legacy_network_and_v1(tmp_path, volume, models):
    network = tmp_path / "old"
    (network / "models").mkdir(parents=True)
    (network / "models/a").write_bytes(DATA+b"/a")
    volume = gv.Volume(volume.path, volume.mount, volume.volume_id, (network,))
    run(tmp_path / "pod", volume)
    first = next(volume.directory.iterdir())
    first.rename(first.with_name(first.stem + "-" + "a"*32 + ".model"))
    run(tmp_path / "new", gv.Volume(volume.path, volume.mount, volume.volume_id))
    assert not models and len(list(volume.directory.iterdir())) == 1


def test_catalog_retains_mali_vision_repair_and_coders():
    catalog = storage.catalog()
    assert not {"14","32","vl","combo","mali4","mali06","mali17","mali4u"}.intersection(catalog)
    assert storage.selection("combo")==storage.selection("duo")==["qwen4","image","moderation"]
    sizes = {a.sha256:a.size for group in catalog.values() for a in group}
    assert {"qwen4", "qwen3-coder-30b", "qwen25-coder-14b", "moderation", "sulphur"} <= set(catalog)
    assert len(catalog["qwen4"]) == 4
    assert sum(a.size for a in catalog["qwen4"]) == 31_991_638_976
    assert "Repair-LoRA" in catalog["qwen4"][2].path and "mmproj-" in catalog["qwen4"][3].path
    assert all("AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF" in asset.url for asset in catalog["qwen4"])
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
    for model, script in [("image","bootstrap"),("duo","install-image-and-vl"),
        ("hyperswap","hyperswap-1a"),("wan","install-wan-video-model"),("video","install"),
                          ("sulphur","install"),("qwen4","install")]:
        output = subprocess.check_output(["bash"], input=(HERE / (script+".sh")).read_bytes(),
                                         env={**env,"AICC_MODEL":model if script=="install" else "video"})
        assert f"{model} ephemeral ".encode() in output and b"MODEL READY" not in output
    # Named installers and bootstrap must explicitly request sharing on each invocation.
    env["AICC_SHARE"] = env["AICC_BACKUP"] = "1"
    for model, script, args in [
        ("duo","install-image-and-vl",[]),
        ("hyperswap","hyperswap-1a",[]),("video","install-wan-video-model",[]),
        ("image","bootstrap",[]),("image","image_quickstart",[]),
        ("video","install",["video"]),("qwen4","install",["qwen4"]),
        *((profile,"bootstrap",["--local",profile]) for profile in
          ["image","qwen4","duo","video","sulphur","coder","hyperswap"])]:
        output = subprocess.check_output(["bash","-s","--",*args,"--share"],
                                         input=(HERE / (script+".sh")).read_bytes(),env=env).decode()
        assert "--share • "+model+" •" in output and "เจ้าของ Pod" in output
        assert "Ctrl+C" in output and "READY" not in output
        assert ("qwen3-coder-30b" if model=="coder" else model+" ephemeral ") in output
        combined = subprocess.check_output(["bash","-s","--",*args,"--share","--qr"],
                                            input=(HERE/(script+".sh")).read_bytes(),env=env).decode()
        assert "--share • "+model+" •" in combined and "สำรองด้วย QR, URL และ API Key" in combined
        assert "READY" not in combined and "QR PNG" not in combined
    # The old AI Server entry point now delegates to the one Qwen4 installer.
    for flags in ([], ["--share"], ["--share","--qr"]):
        output = subprocess.check_output(["bash", HERE.parent/"ai-server/install.sh", *flags, "--local"],
                                         env={**env, "RUNPOD_POD_ID":"testpod"},text=True)
        assert "qwen4 ephemeral 31991638976 bytes (plan only)" in output
        assert ("--share • qwen4" in output) == ("--share" in flags)
        assert ("QR, URL" in output) == ("--qr" in flags)
    for old in ("14","32","vl","mali4", "mali4u", "mali17", "mali06"):
        assert old not in storage.catalog()
        blocked = subprocess.run(["bash", HERE/"bootstrap.sh", "--share","--qr",old],env=env,
                                 capture_output=True,text=True)
        assert blocked.returncode == 2 and "qwen4" in blocked.stderr
    for script in ["bootstrap.sh", "install.sh"]:
        blocked = subprocess.run(["bash","-s","--","--qr","combo"],input=(HERE/script).read_bytes(),env=env)
        assert blocked.returncode == 2
    for flag in ["--volume","--scan","--migrate","--clean-retired","--unknown"]:
        blocked = subprocess.run(["bash","-s","--","--share",flag],input=(HERE/"bootstrap.sh").read_bytes(),env=env)
        assert blocked.returncode == 2
    env.pop("AICC_STORAGE")
    for args, expectation in [([], "image auto"), (["--local"], "image ephemeral"),
                              (["--local", "video"], "video ephemeral"), (["--network"], "image network"),
                              (["--global"], "image global (ตาม Pod ยังไม่ตรวจ ID)"), (["main", "combo"], "duo auto")]:
        output = subprocess.check_output(["bash", "-s", "--", *args], input=(HERE / "bootstrap.sh").read_bytes(), env=env)
        assert expectation.encode() in output and b"plan only" in output and b"--share" not in output and b"API Key" not in output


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


def test_each_runtime_round_trips_with_origin_disabled(tmp_path, volume, monkeypatch):
    # Preserve every registered runtime path, including GGUF shards, VAE, LoRA and Ollama manifests.
    groups = storage.catalog()
    payloads = {}
    original = tmp_path / "pod"
    for group, rows in groups.items():
        for i, asset in enumerate(rows):
            content = ("fixture:" + asset.sha256).encode()
            path = original / asset.path
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            digest = hashlib.sha256(content).hexdigest()
            payloads[digest] = content
            rows[i] = Asset(asset.path, len(content), digest, asset.url)
    monkeypatch.setattr(storage.http, "download", lambda *_: pytest.fail("unexpected download"))
    store = storage.Store(original, volume, storage.Report(original), groups)
    store.audit(migrate=True)
    assert len(store.valid) == len(payloads)
    shutil.rmtree(original)
    monkeypatch.setattr(storage, "catalog", lambda: groups)
    for profile in [*groups, "combo", "duo", "video"]:
        pod = tmp_path / profile
        pod.mkdir()
        store = storage.Store(pod, volume, storage.Report(pod), groups)
        storage.prepare(store, profile, 0)
        assert store.report.state["reused"] == storage.selection(profile)
        for name in storage.selection(profile):
            if name == "qwen4" and profile in ("combo", "duo"):
                assert [p.read_bytes() for p in storage.mali_paths(pod)] == [payloads[a.sha256] for a in groups[name]]
                assert not any((pod / a.path).exists() for a in groups[name])
                continue
            for a in groups[name]:
                assert (pod / a.path).read_bytes() == payloads[a.sha256]
    assert len(list(volume.directory.iterdir())) == len(payloads)


def test_separate_processes_download_once(tmp_path, volume, models):
    programs = []
    # Independent Python interpreters, sharing only the mounted files and the kernel lock.
    code = """
import json,sys
from pathlib import Path
import global_volume as gv, storage
root,mount,number,spec=sys.argv[1:]
root, mount=Path(root), Path(mount)
m=gv.Mount(int(number),'fuse','fixture',False)
gv.mounts=lambda: {mount:m}
v=gv.Volume(mount,m,"gsb_sim")
storage.http.GIB=1
storage.http.time.sleep=lambda n:None
store=storage.Store(root,v,storage.Report(root),{'one':[storage.http.Asset(**json.loads(spec))]})
storage.prepare(store,'one',0)
"""
    for n in range(3):
        pod = tmp_path / f"pod{n}"
        pod.mkdir()
        programs.append(subprocess.Popen([sys.executable, "-c", code, str(pod), str(volume.path),
            str(volume.mount.number), json.dumps(vars(storage.catalog()["one"][0]))], cwd=HERE))
    for program in programs:
        assert program.wait(timeout=20) == 0
    assert models == [("/a", 0), ("/a", 109)]


def test_directory_read_error_stops_transfer(tmp_path, volume, models, monkeypatch):
    original = Path.iterdir
    def deny(path):
        if path == volume.directory:
            raise PermissionError("unreadable index")
        return original(path)
    monkeypatch.setattr(Path, "iterdir", deny)
    with pytest.raises(PermissionError):
        run(tmp_path / "pod", volume)
    assert models == []


def test_symlink_and_nested_mount_blocked(tmp_path, volume, models):
    gv.mounts()[volume.directory / "shadow"] = gv.Mount(4, "tmpfs", "fake", False)
    with pytest.raises(RuntimeError):
        run(tmp_path / "pod", volume)
    del gv.mounts()[volume.directory / "shadow"]
    (volume.directory / "malicious").symlink_to(tmp_path / "elsewhere")
    with pytest.raises(ValueError, match="symlink"):
        run(tmp_path / "pod", volume)
    assert not models


def test_restart_checks_local_and_reuses_prior_remote_readback(tmp_path, volume, models, monkeypatch):
    root = tmp_path / "pod"
    run(root, volume)
    original = Path.open
    reads = []
    def track(path, *args, **kwargs):
        if path.parent == volume.directory:
            reads.append(path)
        return original(path, *args, **kwargs)
    monkeypatch.setattr(Path, "open", track)
    store = run(root, volume)
    assert not reads
    assert store.report.state["reused"] == ["one"]
    store.audit()
    assert len(reads) == 1
    reads[0].write_bytes(b"x" * (len(DATA) + 2))
    run(root, volume)
    assert len(models) == 2
    assert len(list(volume.directory.glob("*.model"))) == 2


def test_maintenance_cli_refuses_fake_mount_and_missing_key(tmp_path):
    pod = tmp_path / "pod"
    pod.mkdir()
    fake = tmp_path / "workspace-global"
    fake.mkdir()
    env = dict(PATH=os.environ["PATH"], AICC_LOCAL_ROOT=str(pod), AICC_HOME=str(HERE),
               AICC_VOLUME=str(fake), RUNPOD_POD_ID="testpod")
    for profile in ("volume", "migrate", "qwen4"):
        cmd = [sys.executable, HERE / "prepare.py", "--probe"] if profile == "qwen4" else ["bash", HERE / "launch.sh"]
        result = subprocess.run(cmd, env={**env, "AICC_PROFILE": profile, "AICC_STATUS": str(pod / "status.json")},
                                capture_output=True, text=True, timeout=10)
        assert result.returncode and "AICC_RUNPOD_READ_KEY" in result.stderr
        assert "READY" not in result.stdout and not list(fake.iterdir())
    assert not list(pod.rglob("*.part"))


def test_standalone_facefusion_variants_and_offline_gate(tmp_path, monkeypatch):
    import importlib.util
    spec = importlib.util.spec_from_file_location("face_worker", HERE.parent / "facefusion-worker/cloud_api.py")
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    catalog = storage.catalog()
    for name in worker.ALLOWED_MODELS:
        groups = storage.selection("ff-" + name)
        files = {Path(asset.path).name for k in groups for asset in catalog[k]}
        assert {name + ".hash", name + ".onnx", "nsfw_1.onnx", "arcface_w600k_r50.onnx"} <= files
        if name.startswith("ghost_"):
            assert "crossface_ghost.onnx" in files
    monkeypatch.delenv("RUNPOD_POD_ID", raising=False)
    assert worker.inference_env("ghost_1_256", tmp_path) is None
    monkeypatch.setenv("RUNPOD_POD_ID", "testpod")
    monkeypatch.setenv("RUNPOD_API_KEY", "secret-key")
    calls = []
    def stage(command, env):
        calls.append(env["AICC_PROFILE"])
        return subprocess.CompletedProcess(command, 1 if len(calls) == 1 else 0)
    monkeypatch.setattr(worker.subprocess, "run", stage)
    with pytest.raises(worker.HTTPException) as exc:
        worker.inference_env("ghost_1_256", tmp_path)
    assert exc.value.status_code == 503 and not worker.STAGED
    for _ in range(2):
        env = worker.inference_env("ghost_1_256", tmp_path)
        assert env["CURL_HOME"] == str(tmp_path) and "RUNPOD_API_KEY" not in env
    assert calls == ["ff-ghost_1_256"] * 2


@pytest.mark.parametrize("spec", [{}, {"network": [], "global": []}, {"persistent": {"path": "/data", "size": 20}}])
def test_auto_without_attached_volumes_reuses_single_copy(tmp_path, models, monkeypatch, spec, capsys):
    monkeypatch.setenv("RUNPOD_POD_ID", "testpod")
    monkeypatch.setenv("RUNPOD_API_KEY", "pod-key")
    monkeypatch.setattr(gv.pod_ports, "request", lambda *_: json.dumps({"id": "testpod", "mounts": spec}))
    monkeypatch.setattr(gv, "mounts", lambda: {})
    root = tmp_path / "pod"
    root.mkdir()
    backend = gv.connect(root)
    assert "ดิสก์ชั่วคราว" in capsys.readouterr().out
    first = run(root, backend)
    assert first.report.state["mode"] == "ephemeral"
    assert first.report.state["connected"] is False and "volumeId" not in first.report.state
    assert first.report.state["inventory"]["one"] == {"complete": True, "bytes": len(DATA)+2}
    assert first.report.state["reused"] == []
    again = run(root, gv.connect(root))
    assert again.report.state["reused"] == ["one"] and len(models) == 2
    assert not list(root.rglob("*.model")) and not (root / gv.DIRECTORY).exists()
    gv.check_runtime(root, again.report.state)
    with pytest.raises(ValueError):
        gv.connect(root, maintenance=True)
    with pytest.raises(ValueError):
        first.audit(migrate=True)
    monkeypatch.setenv("AICC_STORAGE", "global")
    with pytest.raises(RuntimeError):
        gv.check_runtime(root, again.report.state)
    with pytest.raises(ValueError):
        gv.connect(root)


def test_explicit_local_runs_without_key_and_detects_corruption(tmp_path, models, monkeypatch):
    import prepare
    root = tmp_path / "pod"
    root.mkdir()
    status = root / "runpod/install.json"
    for k,v in dict(AICC_STATUS=str(status), AICC_LOCAL_ROOT=str(root), AICC_PROFILE="one",
                    AICC_STORAGE="local", RUNPOD_POD_ID="testpod", AICC_PIN_STORAGE="1").items():
        monkeypatch.setenv(k,v)
    for k in ["RUNPOD_API_KEY", "AICC_RUNPOD_READ_KEY"]:
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(gv.pod_ports, "request", lambda *_: pytest.fail("unexpected API call"))
    monkeypatch.setattr(storage, "check_capacity", lambda *_: None)
    prepare.main("--probe")
    prepare.main("--stage")
    prepare.main("--runtime")
    prepare.main("--ready")
    assert json.loads(status.read_text())["phase"] == "ready"
    f = root / "models/a"
    f.write_bytes(b"x"*f.stat().st_size)
    prepare.main("--stage")
    assert len(models) == 4 and f.read_bytes() == DATA+b"/a"
    monkeypatch.setenv("AICC_PROFILE", "two")
    with pytest.raises(RuntimeError):
        prepare.main("--runtime")
    with pytest.raises(ValueError):
        prepare.main("--migrate")
    assert len(models) == 4


def test_network_only_and_migration_to_global(tmp_path, models, volume, monkeypatch):
    old = volume.path
    table = gv.mounts()
    table[old] = gv.Mount(volume.mount.number, "nfs4", "fixture", False)
    network = {"volumeId":"net_123","path":str(old)}
    spec = {"network":[network]}
    monkeypatch.setattr(gv.pod_ports, "request", lambda *_: json.dumps({"id":"testpod","mounts":spec}))
    backend = gv.connect(tmp_path / "one")
    assert backend.mode == "network"
    first = run(tmp_path / "one",backend)
    assert first.report.state["volumeId"] == "net_123" and first.report.state["connected"]
    reused = run(tmp_path / "two",gv.connect(tmp_path / "two"))
    assert len(models) == 2 and reused.report.state["reused"] == ["one"]
    gv.check_runtime(tmp_path / "two", reused.report.state)
    with pytest.raises(ValueError):
        gv.connect(tmp_path / "one", maintenance=True)
    monkeypatch.setenv("AICC_STORAGE", "network")
    assert gv.connect(tmp_path / "one", maintenance=True).mode == "network"
    monkeypatch.setenv("AICC_STORAGE", "auto")
    spec["network"].append({"path":"/unmounted","volumeId":"other"})
    with pytest.raises(ValueError, match="AICC_VOLUME"):
        gv.connect(tmp_path / "one")
    monkeypatch.setenv("AICC_VOLUME", str(old))
    assert gv.connect(tmp_path / "one").volume_id == "net_123"
    monkeypatch.delenv("AICC_VOLUME")
    spec["network"].pop()
    new = tmp_path / "global"
    new.mkdir()
    spec["global"] = [{"volumeId":GLOBAL_A,"path":str(new)}]
    with pytest.raises(ValueError):
        gv.connect(tmp_path / "three")
    table[new] = volume.mount
    chosen = gv.connect(tmp_path / "three")
    assert chosen.mode == "global"
    migrated = run(tmp_path / "three", chosen)
    assert len(models) == 2 and migrated.used == len(DATA)+2
    assert len(list(backend.directory.glob("*.model"))) == 1


def test_no_automatic_downgrade_during_install(tmp_path, models, volume, monkeypatch):
    import prepare
    root = tmp_path / "pod"
    root.mkdir()
    for k,v in dict(AICC_LOCAL_ROOT=str(root),AICC_PROFILE="one",AICC_STATUS=str(root/"install.json"),
                    AICC_PIN_STORAGE="1").items():
        monkeypatch.setenv(k,v)
    prepare.main("--probe")
    gv.mounts().clear()
    monkeypatch.setattr(gv.pod_ports,"request",lambda *_: json.dumps({"id":"testpod","mounts":{}}))
    with pytest.raises(RuntimeError,match="เปลี่ยนระหว่างติดตั้ง"):
        prepare.main("--stage")
    assert not models and not list(root.rglob("*.part"))


def test_auto_rejects_ambiguous_or_unhealthy_attachments(tmp_path, volume, monkeypatch):
    root = tmp_path/"pod"
    for spec in ({"global":None},{"network":[{}]},{"external":[{}]},{"unexpected":[]},
                 {"network":[{"path":str(volume.path),"volumeId":"net_123"}]}):
        with pytest.raises(ValueError):
            gv.select(root,spec,{}, {})
    for hint in ({"RUNPOD_VOLUME_ID":"net_123"},{"AICC_VOLUME":"/custom"},{"AICC_WRITER_POD":"other"}):
        with pytest.raises(ValueError):
            gv.select(root,{}, {},hint)
    with pytest.raises(ValueError):
        gv.select(root,{},gv.mounts(),{})
    monkeypatch.setattr(gv.pod_ports,"request",lambda *_: (_ for _ in ()).throw(RuntimeError("HTTP 403")))
    with pytest.raises(RuntimeError,match="HTTP 403"):
        gv.connect(root)


def test_switch_runpod_accounts_then_reuse_on_another_pod(tmp_path, models, volume, monkeypatch):
    first = run(tmp_path / "a", volume)
    original = next(volume.directory.glob("*.model"))
    assert first.report.state["volumeId"] == GLOBAL_A and len(models) == 2

    # Same kernel mount number but a fresh Pod under a different account.
    other = tmp_path / "B storage"
    other.mkdir()
    monkeypatch.setenv("RUNPOD_POD_ID", "pod-b")
    monkeypatch.setenv("RUNPOD_API_KEY", "key-b")
    with pytest.raises(RuntimeError, match="Pod"):
        gv.check_runtime(first.local, first.report.state)
    gv.mounts().clear()
    gv.mounts()[other] = volume.mount

    def request(host, route, key):
        pod = os.environ["RUNPOD_POD_ID"]
        assert (host, route, key) == ("api.runpod.io", "/v2/pods/" + pod, "key-b")
        return json.dumps({"id": pod, "mounts": {"global": [{"volumeId": GLOBAL_B, "path": str(other)}]}})
    monkeypatch.setattr(gv.pod_ports, "request", request)
    root = tmp_path / "b"
    root.mkdir()
    monkeypatch.setenv("AICC_GLOBAL_VOLUME_ID", GLOBAL_A)
    with pytest.raises(ValueError, match="AICC_GLOBAL_VOLUME_ID"):
        gv.connect(root)
    assert not list(other.iterdir())
    monkeypatch.delenv("AICC_GLOBAL_VOLUME_ID")
    selected = gv.connect(root, maintenance=True)
    fresh = storage.Store(root, selected, storage.Report(root))
    fresh.audit()
    assert fresh.used == 0 and not fresh.report.state["verified"]

    # A trusted copy is explicitly made available to B. The installer cannot access account A.
    transferable = tmp_path / "transfer"
    transferable.mkdir()
    shutil.copyfile(original, transferable / original.name)
    monkeypatch.setenv("AICC_IMPORT_DIRS", str(transferable))
    imported = storage.Store(root, selected, storage.Report(root))
    imported.audit(migrate=True)
    assert imported.report.state["verified"] == ["one"]
    assert next(selected.directory.glob("*.model")).read_bytes() == original.read_bytes() == DATA+b"/a"
    monkeypatch.delenv("AICC_IMPORT_DIRS")
    monkeypatch.setenv("RUNPOD_POD_ID", "next-b")
    monkeypatch.setenv("AICC_GLOBAL_VOLUME_ID", GLOBAL_B)
    new_root = tmp_path / "replacement"
    new = run(new_root, gv.connect(new_root))
    assert new.report.state["reused"] == ["one"] and len(models) == 2
    assert new.report.state["volumeId"] == GLOBAL_B and new.report.state["podId"] == "next-b"
    assert "key-b" not in new.report.path.read_text()
    gv.check_runtime(new_root, new.report.state)


def test_optional_global_pin_never_downgrades(tmp_path):
    root = tmp_path / "pod"
    network = tmp_path / "network"
    table = {network: gv.Mount(7, "nfs4", "network", False)}
    net = {"network": [{"volumeId": "net-b", "path": str(network)}]}
    pin = {"AICC_GLOBAL_VOLUME_ID": GLOBAL_A}
    for spec in ({}, net):
        with pytest.raises(ValueError, match="Global Volume"):
            gv.select(root, spec, table, pin)
    for bad in ("", " / ", "a:b", "x"*97):
        with pytest.raises(ValueError, match="AICC_GLOBAL_VOLUME_ID"):
            gv.requested({"AICC_GLOBAL_VOLUME_ID": bad})
    assert gv.select(root, net, table, {**pin, "AICC_STORAGE": "network"}).mode == "network"
    assert gv.select(root, {}, {}, {**pin, "AICC_STORAGE": "local"}).mode == "ephemeral"


def test_global_source_must_uniquely_identify_current_mount(tmp_path):
    root, mount, other = (tmp_path / x for x in ("local", "global", "other"))
    attachment = {"volumeId": GLOBAL_B}
    spec = {"global": [attachment]}
    table = {mount: gv.Mount(3, "fuse", "runpod:"+GLOBAL_B, False)}
    assert gv.select(root, spec, table, {}).path == mount
    table[other] = gv.Mount(4, "fuse", GLOBAL_B, False)
    with pytest.raises(ValueError):
        gv.select(root, spec, table, {})
    table[mount] = gv.Mount(3, "fuse", GLOBAL_B+"-other", False)
    assert gv.select(root, spec, table, {}).path == other
    attachment["path"] = str(mount)
    with pytest.raises(ValueError, match="path"):
        gv.select(root, spec, table, {})
    del table[other]
    del attachment["path"]
    with pytest.raises(ValueError):
        gv.select(root, spec, table, {})
    attachment["path"] = str(mount)
    for extra in ({"global": [attachment, attachment]}, {"external": [{}]}, {"persistent": {"path": "/x"}},
                  {"network": [{"volumeId": GLOBAL_B, "path": str(other)}]}):
        with pytest.raises(ValueError):
            gv.select(root, {**spec, **extra}, table, {})


@pytest.mark.parametrize("status", [401, 403, 404, 429])
def test_old_template_credential_stays_scoped_to_current_pod(monkeypatch, status, capsys):
    env = dict(AICC_RUNPOD_READ_KEY="team-a-key", RUNPOD_API_KEY="pod-b-key", RUNPOD_POD_ID="pod-b")
    keys = []
    def request(host, route, key):
        assert (host, route) == ("api.runpod.io", "/v2/pods/pod-b")
        keys.append(key)
        if key == "team-a-key":
            raise RuntimeError(f"HTTP {status}")
        return json.dumps({"id": "pod-b", "mounts": {"global": [{"volumeId": GLOBAL_B}]}})
    monkeypatch.setattr(gv.pod_ports, "request", request)
    if status == 429:
        with pytest.raises(RuntimeError, match="HTTP 429"):
            gv.attachment(env)
        assert keys == ["team-a-key"]
    else:
        assert gv.attachment(env)["global"][0]["volumeId"] == GLOBAL_B
        assert keys == ["team-a-key", "pod-b-key"]
    monkeypatch.setattr(gv.pod_ports, "request", lambda *_: '{"id":"pod-a","mounts":{}}')
    with pytest.raises(ValueError):
        gv.attachment(env)
    monkeypatch.setattr(gv.pod_ports, "request", lambda *_: (_ for _ in ()).throw(RuntimeError("HTTP 403")))
    with pytest.raises(RuntimeError, match="HTTP 403") as failure:
        gv.attachment(env)
    captured = capsys.readouterr()
    assert all(k not in captured.out+captured.err+str(failure.value) for k in keys)


def test_attachment_change_during_install_stops_before_transfer(tmp_path, models, volume, monkeypatch):
    import prepare
    root = tmp_path / "pod"
    root.mkdir()
    status = root / "install.json"
    for k, v in dict(AICC_LOCAL_ROOT=str(root), AICC_PROFILE="one", AICC_STATUS=str(status),
                     AICC_PIN_STORAGE="1").items():
        monkeypatch.setenv(k, v)
    monkeypatch.setattr(storage, "check_capacity", lambda *_: None)
    prepare.main("--probe")
    updated = {"global": [{"volumeId": GLOBAL_B, "path": str(volume.path)}]}
    monkeypatch.setattr(gv.pod_ports, "request", lambda *_: json.dumps({"id": "testpod", "mounts": updated}))
    with pytest.raises(RuntimeError, match="เปลี่ยนระหว่างติดตั้ง"):
        prepare.main("--stage")
    assert not models and not list(volume.directory.iterdir())
    prepare.main("--probe")
    prepare.main("--stage")
    monkeypatch.delenv("RUNPOD_API_KEY")
    prepare.main("--runtime")
    prepare.main("--ready")
    state = json.loads(status.read_text())
    assert state["volumeId"] == GLOBAL_B and state["phase"] == "ready"
    status.write_text(json.dumps({**state, "volumeId": GLOBAL_A}))
    with pytest.raises(RuntimeError, match="Volume"):
        prepare.main("--runtime")


def test_mali_global_only_streams_resumes_and_reuses(tmp_path, volume, monkeypatch):
    import io
    import urllib.request
    import cache_mali_global
    scratch = tmp_path / "ram"
    scratch.mkdir()
    active = tmp_path / "active-pod"
    active.mkdir()
    status = active / "install.json"
    status.write_bytes(b"Phukan running")
    monkeypatch.setenv("AICC_STATUS", str(status))
    monkeypatch.setenv("AICC_STORAGE", "local")
    monkeypatch.setenv("AICC_LOCAL_ROOT", str(active))
    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.delenv("HUGGING_FACE_HUB_TOKEN", raising=False)
    rows = [Asset(f"model-{i}", len(DATA), hashlib.sha256(DATA[:-1] + bytes([i])).hexdigest(),
                  f"https://huggingface.co/AtomicChat/mock/{i}") for i in range(4)]
    monkeypatch.setattr(storage, "catalog", lambda: {"qwen4": rows, "image": [storage.http.image_asset()]})
    monkeypatch.setattr(cache_mali_global.time, "sleep", lambda _: None)
    calls = []

    def open_url(self, req, timeout):
        n = int(req.full_url.rsplit("/", 1)[1])
        offset = 16 if req.get_header("Range") else 0
        calls.append((n, offset))
        content = DATA[:-1] + bytes([n])
        if not n and not offset:
            content = content[:16]
        else:
            content = content[offset:]
        reply = io.BytesIO(content)
        reply.status = 206 if offset else 200
        reply.headers = {"Content-Range": f"bytes {offset}-{len(DATA)-1}/{len(DATA)}"}
        return reply

    monkeypatch.setattr(urllib.request.OpenerDirector, "open", open_url)
    for _ in range(2):
        cache_mali_global.cache(scratch)
        assert os.environ["AICC_STORAGE"] == "local"
        assert list(active.iterdir()) == [status] and status.read_bytes() == b"Phukan running"
        assert all(not (scratch / asset.path).exists() for asset in rows)
        assert len(list(volume.directory.glob("*.model"))) == len(rows)
        for i, row in enumerate(rows):
            path = volume.directory / f"{row.sha256}-{row.size}.model"
            assert path.read_bytes() == DATA[:-1] + bytes([i])
    assert calls == [(0, 0), (0, 16), (1, 0), (2, 0), (3, 0)]


def test_mali_global_only_refuses_network_or_local(tmp_path, monkeypatch):
    import cache_mali_global
    monkeypatch.setattr(gv, "attachment", lambda _: {"network": [{"volumeId": "test", "path": "/workspace"}]})
    monkeypatch.setenv("AICC_STORAGE", "network")
    monkeypatch.setenv("AICC_STATUS", str(tmp_path / "active"))
    with pytest.raises(ValueError, match="ไม่ได้แนบ Global Volume"):
        cache_mali_global.cache(tmp_path)
    assert not list(tmp_path.iterdir())


def test_second_terminal_releases_installer_lock_only_for_running_share(tmp_path):
    root = tmp_path / "runpod"
    home = root / "source/runpod"
    home.mkdir(parents=True)
    script = (HERE / "install.sh").read_text()
    lock = script[script.index('  exec 9>"$root/bootstrap.lock"'):script.index('  src="$root/source"')]
    worker = home / "share_worker.py"
    worker.write_text('import time\nprint("started",flush=True)\ntime.sleep(15)\n')
    first = subprocess.Popen(["bash", "-c", '''
        exec 9>"$1/bootstrap.lock"
        flock -n 9 || exit 2
        python3 -u "$1/source/runpod/share_worker.py" image 41415 9>&-
        echo finished
    ''', "_", root], stdout=subprocess.PIPE)
    try:
        assert first.stdout.readline() == b"started\n"
        for plan in ("1", "0"):
            second = subprocess.run(["bash", "-ec", lock], capture_output=True, text=True, timeout=12,
                                    env=dict(os.environ, root=str(root), profile="image", AICC_PLAN=plan))
            if plan == "1":
                assert second.returncode != 0 and first.poll() is None
            else:
                assert second.returncode == 0 and "หยุดตัวแชร์เดิม" in second.stdout
                assert first.wait(timeout=2) == 0
    finally:
        first.terminate()
        first.wait()


def test_duo_global_disk_with_phukan_already_installed(tmp_path, monkeypatch, capsys):
    import prepare
    gib = 1024**3
    groups = storage.catalog()
    root = tmp_path / "pod"
    root.mkdir()
    for group in ("image", "moderation"):
        for asset in groups[group]:
            path = root / asset.path
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("wb") as f:
                f.truncate(asset.size)
    from types import SimpleNamespace
    monkeypatch.setattr(shutil, "disk_usage", lambda _: SimpleNamespace(free=int(20.5*gib)))
    monkeypatch.setenv("AICC_LOCAL_ROOT", str(root))
    monkeypatch.setenv("AICC_PROFILE", "duo")
    monkeypatch.setattr(prepare, "gpu_info", lambda: dict(name="A40", memoryTotalMiB=46068))
    monkeypatch.setattr(prepare, "memory_info", lambda: dict(totalBytes=int(46.57*gib)))
    monkeypatch.setattr(gv, "connect", lambda *a, **kw: SimpleNamespace(
        mode="global", path=tmp_path / "mount", mount=SimpleNamespace(number=1), volume_id=GLOBAL_A))
    prepare.main("--check")
    assert "ว่าง 20.5 GiB ต้องใช้ 18.0 GiB" in capsys.readouterr().out
    for mode in ("ephemeral", "network"):
        with pytest.raises(RuntimeError, match="พื้นที่ดิสก์"):
            storage.check_capacity(root, storage.selection("duo"), groups, 18*gib, mode)
        assert "ต้องใช้ 47.8 GiB" in capsys.readouterr().out
    (root / groups["image"][0].path).unlink()
    with pytest.raises(RuntimeError, match="พื้นที่ดิสก์"):
        prepare.main("--check")


def test_duo_global_reads_shards_and_streams_only_missing_weights(tmp_path, volume, monkeypatch):
    import cache_mali_global
    import io
    root = tmp_path / "pod"
    root.mkdir()
    names = [Path(a.path).name for a in storage.catalog()["qwen4"]]
    data = [DATA + bytes([i]) for i in range(6)]
    rows = [Asset(f"models/{name}", len(blob), hashlib.sha256(blob).hexdigest(), "https://test.invalid")
            for name, blob in zip(names + ["image", "safety"], data)]
    groups = {"qwen4": rows[:4], "image": [rows[4]], "moderation": [rows[5]]}
    monkeypatch.setattr(storage, "catalog", lambda: groups)
    (root / "models").mkdir()
    for i in (4, 5):
        (root / rows[i].path).write_bytes(data[i])
    calls = []
    def download(asset, http):
        calls.append(asset)
        assert asset == rows[3]
        return type("Source", (), {"open": lambda self, mode: io.BytesIO(data[3])})()
    monkeypatch.setattr(cache_mali_global, "RemoteWeights", download)
    monkeypatch.setattr(storage.http, "download", lambda *_: pytest.fail("no local download"))
    store = storage.Store(root, volume, storage.Report(root))
    for i in range(3):
        store.canonical(rows[i]).write_bytes(data[i])
    for _ in range(2):
        storage.prepare(store, "duo", 0)
        paths = storage.mali_paths(root)
        assert [p.name for p in paths] == names
        assert all(p.is_symlink() and p.resolve().parent == volume.directory for p in paths)
        assert [p.read_bytes() for p in paths] == data[:4]
        assert not any((root / a.path).exists() for a in rows[:4])
        assert store.report.state["verified"] == storage.selection("duo")
        store = storage.Store(root, volume, storage.Report(root))
    assert calls == [rows[3]]
