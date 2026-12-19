"""Local network and process tests, no GPU or external credentials required."""
import hashlib
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import image_install as install
import qwen_download as qwen

DATA = bytes(range(256)) * 64


@pytest.fixture
def origin(monkeypatch):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            start = int(self.headers["Range"].split("=")[1][:-1])
            requests.append(start)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{len(DATA)-1}/{len(DATA)}")
            self.send_header("Content-Length", str(len(DATA) - start))
            self.end_headers()
            self.wfile.write(DATA[start:] if start else DATA[:4096])

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        monkeypatch.setattr(qwen, "SIZE", len(DATA))
        monkeypatch.setattr(qwen, "SHA256", hashlib.sha256(DATA).hexdigest())
        monkeypatch.setattr(qwen, "URL", f"http://127.0.0.1:{server.server_port}/model")
        monkeypatch.setattr(qwen, "GIB", 1024)
        try:
            yield requests
        finally:
            server.shutdown()


def test_download_reconnect_verify_and_reuse(tmp_path, origin):
    target = tmp_path / qwen.CHECKPOINT
    progress = install.Progress()
    assert qwen.download(target, "", progress)
    assert origin == [0, 4096]
    assert target.read_bytes() == DATA
    assert not qwen.download(target, "", progress)
    assert origin == [0, 4096]
    assert progress.state == {"phase": "verify", "percent": 100}


def test_resume_from_prior_run_and_isolate_corruption(tmp_path, origin):
    target = tmp_path / "model.safetensors"
    target.write_bytes(b"x" * len(DATA))
    part = tmp_path / "model.safetensors.part"
    part.write_bytes(DATA[:90])
    assert qwen.download(target, "", install.Progress())
    assert origin == [90] and target.read_bytes() == DATA
    assert next(tmp_path.glob("*.invalid-*")).read_bytes() == b"x" * len(DATA)
    assert not part.exists()


def test_checksum_failure_does_not_publish(tmp_path, origin):
    part = tmp_path / "model.part"
    part.write_bytes(b"x" * 30)
    with pytest.raises(RuntimeError, match="SHA-256"):
        qwen.download(tmp_path / "model", "", install.Progress())
    assert not (tmp_path / "model").exists()


def test_key_is_private_and_persistent(tmp_path, monkeypatch):
    monkeypatch.setattr(install, "ROOT", tmp_path)
    monkeypatch.setattr(install, "HERE", tmp_path)
    monkeypatch.delenv("IMAGE_API_KEY", raising=False)
    shutil.copy(HERE / ".env.example", tmp_path)
    key = install.configure()
    assert len(key) >= 32 and install.configure() == key
    assert (tmp_path / ".env").stat().st_mode & 0o777 == 0o600


def test_progress_never_reports_ready_and_checks_ports(tmp_path, monkeypatch):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    monkeypatch.setattr(install, "BRIDGE_PORT", port)
    monkeypatch.setattr(install, "STATE", tmp_path)
    progress = install.Progress()
    with progress.serve():
        setup = install.get(f"http://127.0.0.1:{port}/health")
        assert setup["elapsed_seconds"] >= 0 and "percent" not in setup
        progress("download", qwen.SIZE // 2 + 1)
        base = f"http://127.0.0.1:{port}"
        assert install.get(base + "/health") == {
            "status": "installing", "comfyui": False, "phase": "download", "percent": 50}
        with pytest.raises(RuntimeError):
            install.ready(base)
        with pytest.raises(RuntimeError, match=str(port)):
            install.check_ports()


def test_ready_requires_auth_and_expected_model(monkeypatch):
    from urllib.error import HTTPError

    def get(url, key=None):
        if url.endswith("/health"):
            return {"status": "ok", "comfyui": True}
        if not key:
            raise HTTPError(url, 401, "unauthorized", {}, None)
        return {"data": [{"id": key}]}

    monkeypatch.setattr(install, "get", get)
    install.ready("http://localhost", install.MODEL)
    with pytest.raises(RuntimeError, match="Qwen"):
        install.ready("http://localhost", "other")


def test_supervisor_restarts_child_and_stops_cleanly(tmp_path):
    record = tmp_path / "calls"
    code = """from pathlib import Path
import sys, time
p = Path(sys.argv[1])
with p.open('a') as f: f.write('x')
if p.stat().st_size > 1: time.sleep(30)
"""
    proc = subprocess.Popen([sys.executable, HERE / "supervise.py", tmp_path, "fixture",
                             sys.executable, "-c", code, record])
    try:
        for _ in range(100):
            if record.exists() and record.read_text() == "xx":
                break
            time.sleep(0.05)
        assert record.read_text() == "xx"
        pid = int((tmp_path / "fixture.child.pid").read_text())
        assert pid > 1
    finally:
        proc.terminate()
        proc.wait(timeout=5)
    assert not (tmp_path / "fixture.child.pid").exists()
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


@pytest.mark.parametrize("ignore_term", [False, True])
def test_force_releases_only_conflicting_listener(monkeypatch, tmp_path, ignore_term):
    code = """
import signal, socket, sys, time
if sys.argv[1] == "True":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
sock = socket.socket()
sock.bind(('127.0.0.1', 0))
sock.listen()
print(sock.getsockname()[1], flush=True)
time.sleep(30)
"""
    monkeypatch.setattr(install, "STATE", tmp_path)
    with socket.socket() as other:
        other.bind(("127.0.0.1", 0))
        other.listen()
        child = subprocess.Popen([sys.executable, "-c", code, str(ignore_term)], stdout=subprocess.PIPE)
        try:
            port = int(child.stdout.readline())
            monkeypatch.setattr(install, "BRIDGE_PORT", port)
            monkeypatch.setattr(install, "COMFY_PORT", 0)
            with pytest.raises(RuntimeError, match=str(port)):
                install.check_ports()
            assert child.poll() is None
            install.check_ports(force=True)
            assert child.wait(timeout=3) == (-9 if ignore_term else -15)
            with socket.create_connection(other.getsockname(), timeout=1):
                pass
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


def test_pip_heartbeat_and_failure(capsys):
    import install_packages
    code = "import time,sys; time.sleep(.15); sys.exit(7)"
    assert install_packages.monitor("comfyui", [sys.executable, "-c", code], .03) == 7
    assert "[pip] comfyui" in capsys.readouterr().out


@pytest.mark.skipif(not shutil.which("bash") or os.name != "posix", reason="Linux shell")
def test_local_venv_reused_and_legacy_preserved(tmp_path):
    opt = tmp_path / "opt"
    opt.mkdir()
    script = (HERE / "venv-path.sh").read_text().replace("/opt", str(opt))
    def resolve(mode):
        return subprocess.check_output(["bash", "-ec", 'STORAGE_PATH="$2"\ndf(){ echo a b c 12000000; }\n'
                                        + script + '\necho "$VENV_DIR"', "_", mode, tmp_path], text=True).strip()
    legacy = tmp_path / "venvs/comfyui/.installed"
    legacy.parent.mkdir(parents=True)
    legacy.touch()
    assert resolve("prepare") == str(tmp_path / "venvs")
    legacy.unlink()
    assert resolve("prepare") == resolve("use") == str(opt / "runpod-image-venvs")


def test_proxy_identifies_client_without_sending_key():
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, self.headers.get("Authorization")))
            if self.headers.get("User-Agent") != "AI-Code-Chat/1.0":
                self.send_error(403)
            elif self.path == "/health":
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"status":"ok","comfyui":true}')
            else:
                self.send_error(401)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            install.check_proxy(f"http://127.0.0.1:{server.server_port}")
        finally:
            server.shutdown()
            thread.join()
    assert requests == [("/health", None), ("/v1/models", None)]


def test_proxy_rejection_shows_http_status(monkeypatch):
    from urllib.error import HTTPError

    def forbidden(base):
        raise HTTPError(base, 403, "Forbidden", {}, None)

    monkeypatch.setattr(install, "ready", forbidden)
    with pytest.raises(RuntimeError, match="HTTP 403"):
        install.check_proxy("https://example.invalid")
