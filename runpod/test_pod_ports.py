"""No paid resources. The test proxy loops back only to fixture-owned HTTP servers."""
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import pod_ports as ports
import image_install


def environment(tmp_path, profile="14", **env):
    return dict(RUNPOD_POD_ID="mypod123", AICC_PROFILE=profile, AICC_LOCAL_ROOT=str(tmp_path), **env)


def free():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def proxy(host, path, key=None):
    assert key is None
    assert host.startswith("mypod123-") and host.endswith(".proxy.runpod.net")
    conn = http.client.HTTPConnection("127.0.0.1", int(host.split("-")[1].split(".")[0]), timeout=2)
    try:
        conn.request("GET", path)
        with conn.getresponse() as response:
            assert response.status == 200
            return response.read()
    finally:
        conn.close()


@pytest.mark.parametrize("profile", ["14", "32", "vl", "combo", "image", "video", "hyperswap"])
def test_pod_http_only_for_all_profiles(tmp_path, monkeypatch, profile, capsys):
    custom = free()
    calls = []

    def api(host, path, key=None):
        calls.append(host)
        if host != "api.runpod.io":
            return proxy(host, path, key)
        assert path == "/v2/pods/mypod123" and key == "pod-read-key"
        return json.dumps({"id": "mypod123", "env": {"SECRET": "must-never-log"},
                           "ports": ["22/tcp", "8888/http", "8765/tcp", f"{custom}/http"]}).encode()

    monkeypatch.setattr(ports, "request", api)
    env = environment(tmp_path, profile, RUNPOD_API_KEY="pod-read-key", RUNPOD_TCP_PORT_22="30211")
    assert ports.choose(env) == custom
    assert calls == ["api.runpod.io", f"mypod123-{custom}.proxy.runpod.net"]
    logged = capsys.readouterr().err
    assert "pod-read-key" not in logged and "must-never-log" not in logged


def test_real_screenshot_ports_and_api_unavailable(tmp_path, monkeypatch):
    env = environment(tmp_path, RUNPOD_API_KEY="unavailable")
    seen = []

    def verify(pod, port):
        seen.append(port)
        if port == 8000:
            raise RuntimeError("HTTP 404")

    monkeypatch.setattr(ports, "verify_route", verify)
    monkeypatch.setattr(ports, "request", lambda *args: b'{"id":"mypod123","ports":["8001/http","8888/http"]}')
    assert ports.choose(env) == 8001
    assert seen == [8001]
    seen.clear()
    monkeypatch.setattr(ports, "request", lambda *args: b'{"id":"other","ports":["4004/http"]}')
    assert ports.choose(env) == 8001
    assert seen == [8000, 8001]
    monkeypatch.setattr(ports, "request", lambda *args: b'{"id":"mypod123","ports":["22/tcp","8888/http"]}')
    with pytest.raises(RuntimeError, match="AICC_PORT"):
        ports.choose(env)


@pytest.mark.parametrize("name,profile,number", [("STORY_PORT", "32", 8001), ("VISION_PORT", "vl", 8081),
    ("IMAGE_PORT", "combo", 8000), ("AICC_PORT", "hyperswap", 65535), ("AICC_PUBLIC_PORT", "14", 80)])
def test_overrides_and_range(tmp_path, name, profile, number):
    env = environment(tmp_path, profile, **{name: str(number)})
    assert ports.candidates(env) == [number]
    assert ports.candidates(dict(env, AICC_PORT="1")) == [1]
    for bad in ("0001", "0", "-1", "65536", "80/tcp", "5000.1", "5000.example"):
        with pytest.raises(ValueError):
            ports.candidates(dict(env, AICC_PORT=bad))


def test_installer_survives_and_wrong_destination_cannot_win(tmp_path, monkeypatch):
    with socket.socket() as busy, socket.socket() as reserved:
        busy.bind(("127.0.0.1", 0))
        busy.listen()
        busy.settimeout(.2)
        reserved.bind(("127.0.0.1", 0))
        wrong = reserved.getsockname()[1]
        custom = free()
        reserved.close()
        attempted = []

        def fetch(host, path, key=None):
            attempted.append(host)
            if host.startswith(f"mypod123-{wrong}."):
                return b'{"status":"ok"}'
            return proxy(host, path, key)

        monkeypatch.setattr(ports, "request", fetch)
        occupied = busy.getsockname()[1]
        env = environment(tmp_path, AICC_HTTP_PORTS=f"{occupied},{wrong},{custom}")
        assert ports.choose(env) == custom
        assert len(attempted) == 2
        with pytest.raises(socket.timeout):
            busy.accept()
        with socket.create_connection(busy.getsockname(), timeout=.5):
            busy.accept()[0].close()


def test_fail_closed_on_unverified_proxy(tmp_path, monkeypatch):
    env = environment(tmp_path, AICC_PORT=str(free()))
    monkeypatch.setattr(ports, "request", lambda *args: b"redirect or stale response")
    monkeypatch.setattr(ports.time, "sleep", lambda *_: None)
    with pytest.raises(RuntimeError, match="HTTP"):
        ports.choose(env)


@pytest.mark.parametrize("profile", ["14", "32", "vl", "combo", "image", "video", "hyperswap"])
def test_busy_http_is_reclaimed_and_verified_on_the_same_port(tmp_path, monkeypatch, capsys, profile):
    code = """
import signal, socket, sys, time
if sys.argv[1] == '14':
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
sockets = [socket.socket(), socket.socket()]
for sock in sockets:
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(('127.0.0.1', 0))
    sock.listen()
print(sock.getsockname()[1], flush=True)
client, _ = sock.accept()
print('connected', flush=True)
time.sleep(30)
"""
    child = subprocess.Popen([sys.executable, "-c", code, profile], stdout=subprocess.PIPE)
    try:
        port = int(child.stdout.readline())
        with socket.create_connection(("127.0.0.1", port), timeout=2):
            assert child.stdout.readline().strip() == b"connected"
            monkeypatch.setattr(ports, "request", proxy)
            env = environment(tmp_path, profile, AICC_HTTP_PORTS=str(port))
            assert ports.choose(env) == port
        assert child.wait(timeout=2) == (-9 if profile == "14" else -15)
        logs = capsys.readouterr()
        assert logs.out == "" and "SIGTERM" in logs.err
        assert "SIGKILL" in logs.err if profile == "14" else "SIGKILL" not in logs.err
        ports.port_cleanup.ensure_free(port)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()


def test_permission_denied_does_not_signal_any_process(monkeypatch):
    def denied():
        raise PermissionError(13, "Permission denied")

    monkeypatch.setattr(ports.port_cleanup, "release", lambda *_: pytest.fail("unexpected takeover"))
    with pytest.raises(PermissionError):
        ports.port_cleanup.acquire(8001, denied)


def test_image_config_on_private_port_collision(tmp_path, monkeypatch):
    monkeypatch.setattr(image_install, "HERE", tmp_path)
    monkeypatch.setattr(image_install, "ROOT", tmp_path)
    monkeypatch.delenv("IMAGE_API_KEY", raising=False)
    shutil.copy(HERE / ".env.example", tmp_path)
    for public in (8188, 8000, 8001, 80, 65535):
        comfy, ollama = ports.private_ports(public)
        assert len({public, comfy, ollama}) == 3
        monkeypatch.setattr(image_install, "BRIDGE_PORT", public)
        monkeypatch.setattr(image_install, "COMFY_PORT", comfy)
        image_install.configure()
        config = (tmp_path / ".env").read_text()
        assert f"IMAGE_PORT={public}\n" in config and f"COMFYUI_PORT={comfy}\n" in config


def test_ollama_failure_points_to_server_log(tmp_path):
    command = '''set -eu
source "$1/monitor.sh"
ollama() { return 6; }
curl() { return 7; }
export -f ollama
start_ollama "$2"
'''
    result = subprocess.run(["bash", "-c", command, "_", HERE, tmp_path], capture_output=True,
                            text=True, env=dict(os.environ, AICC_HOME=str(HERE), OLLAMA_HOST=f"127.0.0.1:{free()}"), timeout=5)
    assert result.returncode != 0 and "server.log" in result.stderr
    assert "MODEL READY" not in result.stdout


def test_takeover_cancels_only_unfinished_work(tmp_path, monkeypatch):
    import runpy
    import sqlite3

    monkeypatch.setenv("AICC_LOCAL_ROOT", str(tmp_path))
    takeover = runpy.run_path(str(HERE / "chat-takeover.py"))
    jobs = tmp_path / "runpod/jobs"
    images, videos = jobs / "images", jobs / "videos"
    images.mkdir(parents=True)
    videos.mkdir()
    with sqlite3.connect(images / "jobs.sqlite3") as db:
        db.execute("CREATE TABLE jobs(id TEXT, record TEXT, status TEXT, updated REAL)")
        for name in ("processing", "queued", "completed"):
            record = json.dumps(dict(id=name, status=name, outputs=["kept.png"]))
            db.execute("INSERT INTO jobs VALUES (?, ?, ?, 0)", (name, record, name))
            (videos / f"{name}.json").write_text(record)
        db.commit()
        takeover["cancel_unfinished_jobs"]()
        for name, raw, status in db.execute("SELECT id, record, status FROM jobs"):
            expected = "completed" if name == "completed" else "cancelled"
            assert status == expected
            for data in (json.loads(raw), json.loads((videos / f"{name}.json").read_text())):
                assert data["status"] == expected
                assert data["outputs"] == ["kept.png"]
    db.close()
