"""Exercise the optional public endpoint without a Runpod account or external jobs."""
from contextlib import contextmanager
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import threading
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import share_worker as share
import share_backup as backup
from bridge import pod_pair

LOCAL = "local-" + "x"*40
PUBLIC = "temporary-" + "y"*40
TOKEN = "T"*43
POD = "fixture123"


def port_number():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def request(port, path, auth="", method="GET", body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request(method, path, body, {"Authorization":auth})
        with conn.getresponse() as response:
            return response.status, response.read()
    finally:
        conn.close()


def proxy(host, path, key=None):
    assert host.startswith(POD+"-") and host.endswith(".proxy.runpod.net")
    port = int(host.split("-")[1].split(".")[0])
    status, result = request(port, path, "Bearer " + key if key else "")
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    return result


@pytest.fixture
def configured(tmp_path, monkeypatch):
    port = port_number()
    monkeypatch.setenv("AICC_BACKUP_PORTS", str(port))
    monkeypatch.setenv("RUNPOD_POD_ID", POD)
    monkeypatch.setenv("AICC_LOCAL_ROOT", str(tmp_path))
    monkeypatch.setenv("AICC_SHARE", "1")
    monkeypatch.setenv("AICC_BACKUP", "1")
    monkeypatch.setenv("AICC_WORKSPACE_QR", "0")
    monkeypatch.setattr(pod_pair, "WORKSPACE", tmp_path / "workspace")
    monkeypatch.setattr(backup.pod_ports, "request", proxy)
    real = secrets.token_urlsafe
    monkeypatch.setattr(secrets, "token_urlsafe", lambda size: TOKEN if size == 32 else real(size))
    return port


@contextmanager
def model_service(profile):
    calls = []
    class Model(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            assert self.path == "/v1/models"
            assert self.headers["Authorization"] == "Bearer " + LOCAL
            self.send_response(200)
            self.end_headers()
            rows = [{"id":name, "type":kind} for kind,name in share.MODELS[profile].items() if kind!="vision"]
            self.wfile.write(json.dumps({"data":rows}).encode())

        def do_POST(self):
            if self.headers.get("Transfer-Encoding") == "chunked":
                data = bytearray()
                while count := int(self.rfile.readline(), 16):
                    data.extend(self.rfile.read(count))
                    self.rfile.readline()
            else:
                data = self.rfile.read(int(self.headers["Content-Length"]))
            calls.append((self.path, self.headers, data))
            self.send_response(200)
            self.send_header("Content-Type","text/event-stream")
            self.end_headers()
            self.wfile.write(b"data: ok\n\ndata: [DONE]\n\n")

    with ThreadingHTTPServer(("127.0.0.1",0),Model) as srv:
        thread = threading.Thread(target=srv.serve_forever,args=(.05,),daemon=True)
        thread.start()
        try:
            yield share.LocalAPI(profile, srv.server_port, LOCAL), calls
        finally:
            srv.shutdown()
            thread.join()


@pytest.mark.parametrize("profile",share.MODELS)
def test_backup_catalog_can_be_paired_for_every_profile(profile, configured, tmp_path):
    api = share.LocalAPI(profile, 1234, LOCAL)
    types = {"swap":"face_swap", "code":"chat"}
    rows = [{"id":name, "type":types.get(kind,kind)} for kind,name in share.MODELS[profile].items() if kind!="vision"]
    if profile.startswith("coder"):
        rows = [{"id":api.model}]
    api.request = Mock(return_value={"data":rows})
    pair = pod_pair.Pairing(POD,configured,backup.role_for(profile),root=tmp_path)
    with TestClient(backup.gateway(api,pair,PUBLIC,"/check","proof")) as client:
        assert client.get("/v1/models").status_code == 401
        assert client.get("/v1/models",headers={"Authorization":"Bearer "+LOCAL}).status_code == 401
        pair.issue()
        headers = {"Authorization":"Pair "+TOKEN}
        assert client.post("/v1/pair").status_code == 401
        reply = client.post("/v1/pair",headers=headers)
        data = reply.json()
        assert data == {"pod":POD,"port":configured,"key":PUBLIC,"role":pair.role}
        assert "no-store" in reply.headers["cache-control"]
        assert client.post("/v1/pair",headers=headers).status_code == 401
        models = client.get("/v1/models",headers={"Authorization":"Bearer "+PUBLIC}).json()["data"]
        assert api.expected == {r["id"] for r in models}
        expected = {"chat":{"chat"}, "studio":{"image"}, "combo":{"image","chat"}, "hyperswap":{"face_swap"}}
        assert expected[pair.role].issubset({r["type"] for r in models})


@pytest.mark.parametrize("profile",["coder14","coder48"])
def test_live_qr_key_and_web_share_are_independent(profile,configured, tmp_path, capsys):
    with model_service(profile) as (api,calls):
        with backup.backup(api,tmp_path) as active:
            assert active
            text = capsys.readouterr().out
            assert text.count("QR PNG") == 1 and LOCAL not in text and TOKEN not in text
            assert f"https://{POD}-{configured}.proxy.runpod.net/v1" in text
            public = text.split("\nAPI Key ")[1].splitlines()[0]
            assert public not in {LOCAL,share.Session(api).token}
            png = tmp_path / f"RunPod-{configured}.png"
            assert png.read_bytes().startswith(b"\x89PNG")
            assert not (tmp_path/"workspace").exists()
            assert request(configured,"/v1/models","Bearer "+public)[0] == 200
            assert request(configured,"/v1/pair","Pair "+TOKEN,"POST")[0] == 200
            assert not png.exists()
            assert request(configured,"/v1/pair","Pair "+TOKEN,"POST")[0] == 401
            body = json.dumps({"model":api.model,"messages":[{"role":"user","content":"ping"}],
                               "stream":True,"tools":[{}],"file":"/private"})
            code, data = request(configured,"/v1/chat/completions","Bearer "+public,"POST",body)
            assert code == 200 and b"[DONE]" in data
            assert calls[0][1]["Authorization"] == "Bearer "+LOCAL
            assert set(json.loads(calls[0][2])) == {"model","messages","stream"}
            assert request(configured,"/v1/chat/completions","Bearer "+public,"POST","{}")[0] == 400
            for path in ("props","files","images/jobs","models/load","../tools"):
                assert request(configured,"/v1/"+path,"Bearer "+public,"POST","{}")[0] == 404
            assert len(calls) == 1
        assert not (tmp_path/f"runpod/new-qr-{configured}.sh").exists()
        with pytest.raises(OSError):
            request(configured,"/v1/models","Bearer "+public)


def test_media_forwarding_preserves_owner_but_never_upgrades_ticket_privileges(tmp_path,configured):
    with model_service("duo") as (api,calls):
        pair = pod_pair.Pairing(POD,configured,"combo",root=tmp_path)
        with TestClient(backup.gateway(api,pair,PUBLIC,"/check","proof")) as client:
            assert client.post("/v1/images/direct/grant").status_code == 401
            headers = {"Authorization":"Bearer "+PUBLIC,"X-Bridge-Owner":"owner","Idempotency-Key":"submit"}
            assert client.post("/v1/images/jobs",headers=headers,content=b"test").status_code == 200
            assert calls[0][1]["Authorization"] == "Bearer "+LOCAL
            assert calls[0][1]["X-Bridge-Owner"] == "owner" and calls[0][1]["Idempotency-Key"] == "submit"
            assert calls[0][2] == b"test"
            headers.update({"X-Mali-Mode": "inpaint", "X-Fictional-Adult-Only": "1"})
            assert client.post("/v1/images/jobs/mali/choose", headers=headers, content=b"confirmed").status_code == 200
            assert {k.lower(): v for k, v in calls[-1][1].items()}["x-fictional-adult-only"] == "1"
            assert client.post("/v1/images/direct/progress",content=b"ticket").status_code == 200
            assert calls[-1][1].get("Authorization") is None and calls[-1][2] == b"ticket"


@pytest.mark.parametrize("profile", share.MODELS)
def test_shared_qr_preserves_unrelated_listener_then_pairs_on_free_port(profile, tmp_path, configured, capsys):
    stubborn = profile == "image"
    code = """
import signal, socket, sys, time
if sys.argv[2] == 'True':
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
listener = socket.create_server(('127.0.0.1', int(sys.argv[1])))
print('ready', flush=True)
time.sleep(45)
"""
    child = subprocess.Popen([sys.executable, "-c", code, str(configured), str(stubborn)], stdout=subprocess.PIPE)
    try:
        assert child.stdout.readline() == b"ready\n"
        with model_service(profile) as (api, _):
            with backup.backup(api, tmp_path) as active:
                assert not active and child.poll() is None
            child.kill()
            child.wait()
            with backup.backup(api, tmp_path) as active:
                assert active
                output = capsys.readouterr()
                assert "QR PNG" in output.out and f"-{configured}.proxy.runpod.net/v1" in output.out
                assert request(configured, "/v1/models")[0] == 401
                status, data = request(configured, "/v1/pair", "Pair " + TOKEN, "POST")
                assert status == 200 and json.loads(data)["port"] == configured
                assert api.check()
        with socket.create_server(("0.0.0.0", configured)):
            pass
    finally:
        if child.poll() is None:
            child.kill()
        child.wait()


def test_wrong_proxy_or_protected_port_never_announces_a_backup(tmp_path, configured, monkeypatch, capsys):
    api = share.LocalAPI("qwen4", 1234, LOCAL)
    with socket.socket() as busy:
        busy.bind(("127.0.0.1",0))
        busy.listen()
        monkeypatch.setenv("AICC_BACKUP_PORTS", f"22,8888,{busy.getsockname()[1]},{configured}")
        seen = []
        def wrong(host, path, key=None):
            seen.append(key)
            return b'"other service"'
        monkeypatch.setattr(backup.pod_ports,"request",wrong)
        with backup.backup(api,tmp_path) as active:
            assert active is None
        assert seen == [None] and busy.getsockname()
    assert not list(tmp_path.rglob("*.png"))
    capture=capsys.readouterr()
    assert "API Key" not in capture.out and "QR PNG" not in capture.out and "HTTP services" in capture.err


def test_worker_keeps_verified_backup_on_registration_failure(tmp_path,configured,monkeypatch,capsys):
    with model_service("coder14") as (api,_):
        monkeypatch.setattr(share.signal, "signal", lambda *_:None)
        monkeypatch.setattr(share,"local_key",lambda *_:LOCAL)
        monkeypatch.setattr(sys,"argv",["share_worker.py",api.profile,str(api.port)])
        monkeypatch.setattr(share.Session, "run", Mock(side_effect=RuntimeError("registration failed")))
        original_sleep = share.time.sleep
        def interrupt(seconds):
            if seconds == 5:
                assert request(configured,"/v1/pair","Pair "+TOKEN,"POST")[0] == 200
                raise KeyboardInterrupt
            original_sleep(seconds)
        monkeypatch.setattr(share.time,"sleep",interrupt)
        with pytest.raises(KeyboardInterrupt):
            share.main()
        assert "ใช้ QR หรือ URL" in capsys.readouterr().out
        assert not list(tmp_path.rglob("*.png"))


def test_duplicate_stop_during_leave_still_finishes_cleanup(tmp_path,configured,monkeypatch):
    handlers = {}
    finished = []
    def send(session, action, **data):
        if action == "join":
            return {"action":"joined", "id":"00000000-0000-0000-0000-000000000000"}
        if action == "poll":
            handlers[share.signal.SIGINT]()
        if action == "leave":
            handlers[share.signal.SIGTERM]()
            finished.append("left")
            return {"action":"ok"}
        pytest.fail("unexpected request")
    monkeypatch.setattr(share.signal, "signal", lambda sig,fn:handlers.update({sig:fn}))
    monkeypatch.setattr(share.Session,"send",send)
    monkeypatch.setattr(share,"local_key",lambda *_:LOCAL)
    with model_service("qwen4") as (api,_):
        monkeypatch.setattr(sys,"argv",["share_worker.py",api.profile,str(api.port)])
        with pytest.raises(KeyboardInterrupt):
            share.main()
    assert finished == ["left"]
    assert not list(tmp_path.rglob("*.png")) and not list(tmp_path.rglob("new-qr-*.sh"))


def test_failed_route_does_not_block_share(tmp_path,configured,monkeypatch,capsys):
    monkeypatch.setattr(backup.pod_ports,"request",lambda *_: b'"wrong destination"')
    monkeypatch.setattr(share.signal,"signal",lambda *_:None)
    monkeypatch.setattr(share,"local_key",lambda *_:LOCAL)
    worker = Mock()
    monkeypatch.setattr(share.Session,"run",worker)
    monkeypatch.setattr(sys,"argv",["share_worker.py","qwen4","14999"])
    share.main()
    worker.assert_called_once()
    output=capsys.readouterr()
    assert "QR PNG" not in output.out and "API Key" not in output.out
    assert "HTTP services" in output.err


def test_reopen_from_second_terminal_without_restarting_bridge(configured, tmp_path, monkeypatch):
    import shutil
    import time

    home = tmp_path / "runpod/source/runpod"
    home.mkdir(parents=True)
    (home / "bridge").mkdir()
    for name in ("share_worker.py", "share_backup.py", "pod_ports.py", "port_cleanup.py", "bridge/pod_pair.py", "bridge/gpu_control.py", "bridge/resource_manager.py"):
        shutil.copy(HERE / name, home / name)
    python = tmp_path / "venvs/bridge/bin/python"
    python.parent.mkdir(parents=True)
    python.write_text(f'#!/bin/bash\nexec "{sys.executable}" "$@"\n')
    python.chmod(0o700)
    monkeypatch.setenv("AICC_PORT", str(configured))
    with (home / "pod_ports.py").open("a") as file:
        file.write('''
def request(host, path, key=None):
    conn = http.client.HTTPConnection("127.0.0.1", int(os.environ["AICC_PORT"]), timeout=5)
    conn.request("GET", path, headers={"Authorization":"Bearer " + key} if key else {})
    with conn.getresponse() as response:
        if response.status != 200:
            raise RuntimeError(f"HTTP {response.status}")
        return response.read()
''')
    with model_service("image") as (api, calls), (tmp_path / "terminal").open("w") as output:
        (home / ".env").write_text(f"IMAGE_PORT={api.port}\nIMAGE_API_KEY={LOCAL}\n")
        old = subprocess.Popen([sys.executable, "-u", "-c",
            f"import socket,time; s=socket.create_server(('127.0.0.1',{configured})); print(1); time.sleep(30)"],
            stdout=subprocess.PIPE)
        assert old.stdout.readline() == b"1\n"
        blocked = subprocess.run(["bash", HERE / "reopen-image.sh"], capture_output=True, timeout=10)
        assert blocked.returncode and old.poll() is None
        old.terminate()
        old.wait()
        terminal = subprocess.Popen(["bash", HERE / "reopen-image.sh"], stdout=output, stderr=output)
        try:
            for _ in range(200):
                text = (tmp_path / "terminal").read_text()
                if "เปิด Terminal นี้ค้างไว้" in text or terminal.poll() is not None:
                    break
                time.sleep(.05)
            assert old.poll() == -15 and terminal.poll() is None, text
            assert "QR PNG" in text and LOCAL not in text and "แชร์ image" not in text
            key = text.split("\nAPI Key ")[1].splitlines()[0]
            assert request(configured, "/v1/models", "Bearer " + key)[0] == 200
            assert api.check() and not calls
        finally:
            for child in (terminal, old):
                child.terminate()
                child.wait(timeout=5)
        assert api.check() and not (tmp_path / f"RunPod-{configured}.png").exists()
