"""Service-side pairing and gateway checks. No model or GPU needed."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import secrets
import sys
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "bridge"))
sys.path.insert(0, str(HERE))
import pod_pair
import pod_chat


@pytest.fixture(autouse=True)
def workspace(tmp_path, monkeypatch):
    jupyter = tmp_path / "workspace"
    jupyter.mkdir()
    monkeypatch.setattr(pod_pair, "WORKSPACE", jupyter)
    monkeypatch.delenv("AICC_WORKSPACE_QR", raising=False)
    return jupyter


@pytest.mark.parametrize("port,role", [(8000, "chat"), (8001, "combo"), (13001, "studio"), (80, "chat"), (65535, "hyperswap"), (8188, "combo")])
def test_png_and_single_redemption(monkeypatch, tmp_path, port, role, capsys, workspace):
    monkeypatch.setenv("RUNPOD_POD_ID", "pod1122")
    token, key = secrets.token_urlsafe(32), secrets.token_urlsafe(36)
    app = FastAPI()
    with patch.object(pod_pair.secrets, "token_urlsafe", return_value=token):
        pod_pair.register_pairing(app, port, role, key, root=tmp_path)
    pair = pod_pair.Pairing("pod1122", port, role, root=tmp_path)
    assert pair.png.read_bytes().startswith(b"\x89PNG")
    assert pair.png.stat().st_mode & 0o777 == 0o600
    visible = workspace / f"RunPod-{port}.png"
    assert list(workspace.iterdir()) == [visible]
    assert visible.read_bytes() == pair.png.read_bytes()
    assert visible.stat().st_mode & 0o777 == 0o600
    output = capsys.readouterr().out + pair.renew.read_text() + pair.state.read_text()
    assert f"QR PNG  {visible}" in output
    assert key not in output and token not in output
    with TestClient(app) as client:
        assert client.post("/v1/pair").status_code == 401
        assert client.post("/v1/pair", headers={"Authorization": "Pair " + "x"*43}).status_code == 401
        def redeem(_):
            return client.post("/v1/pair", headers={"Authorization": "Pair " + token})
        with ThreadPoolExecutor(5) as pool:
            replies = list(pool.map(redeem, range(5)))
        assert sorted(r.status_code for r in replies) == [200, 401, 401, 401, 401]
        result = next(r for r in replies if r.status_code == 200)
        assert result.json() == {"pod": "pod1122", "role": role, "port": port, "key": key}
        assert "no-store" in result.headers["cache-control"]
        assert not pair.png.exists() and not pair.state.exists() and not visible.exists()


def test_renewal_expiry(tmp_path):
    pair = pod_pair.Pairing("test-pod", 8000, "chat", root=tmp_path)
    old, fresh = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    with patch.object(pod_pair.secrets, "token_urlsafe", side_effect=[old, fresh]):
        pair.issue()
        first = pair.workspace_png.read_bytes()
        pair.issue()
    assert first != pair.workspace_png.read_bytes() == pair.png.read_bytes()
    assert not pair.claim(old)
    assert pair.workspace_png.exists()
    assert not pod_pair.Pairing("another", 8000, "chat", root=tmp_path).claim(fresh)
    with patch.object(pod_pair.time, "time", return_value=json.loads(pair.state.read_text())["expires"]):
        assert not pair.claim(fresh)
    assert not pair.png.exists() and not pair.workspace_png.exists()


def test_different_pod_keeps_its_workspace_qr(tmp_path):
    older = pod_pair.Pairing("oldpod", 8001, "chat", root=tmp_path / "a")
    newer = pod_pair.Pairing("newpod", 8001, "studio", root=tmp_path / "b")
    token = secrets.token_urlsafe(32)
    with patch.object(pod_pair.secrets, "token_urlsafe", return_value=token):
        older.issue()
    newer.issue()
    assert older.claim(token)
    assert newer.workspace_png.read_bytes() == newer.png.read_bytes()


def test_stop_clears_only_matching_qr_before_switch(tmp_path, workspace):
    chat = pod_pair.Pairing("testpod", 8001, "chat", root=tmp_path)
    studio = pod_pair.Pairing("testpod", 8002, "studio", root=tmp_path)
    chat.issue()
    studio.issue()
    studio.workspace_png.write_bytes(b"another pod")
    pod_pair.revoke_all(tmp_path)
    assert not chat.workspace_png.exists()
    assert studio.workspace_png.read_bytes() == b"another pod"
    for pair in (chat, studio):
        assert not pair.state.exists() and not pair.png.exists() and not pair.renew.exists()


def test_workspace_fallback_and_opt_out(tmp_path, monkeypatch, capsys):
    pair = pod_pair.Pairing("testpod", 8001, "chat", root=tmp_path)
    target = tmp_path / "other"
    target.write_text("unchanged")
    pair.workspace_png.symlink_to(target)
    pair.issue()
    output = capsys.readouterr()
    assert f"QR PNG  {pair.png}" in output.out and str(pod_pair.WORKSPACE) in output.err
    assert target.read_text() == "unchanged"
    pair.workspace_png.unlink()
    monkeypatch.setenv("AICC_WORKSPACE_QR", "0")
    pair.issue()
    assert not pair.workspace_png.exists() and pair.png.exists()
    assert "AICC_WORKSPACE_QR=0" in pair.renew.read_text()


def test_chat_proxy_rejects_unauthorized_or_unrelated_requests(monkeypatch):
    monkeypatch.delenv("RUNPOD_POD_ID", raising=False)
    key = secrets.token_urlsafe(32)
    with pytest.raises(ValueError):
        pod_chat.create_app(8000, 11435, "not-allowed", key)
    with TestClient(pod_chat.create_app(8000, 11435, "qwen4-prompt", key)) as client:
        assert client.get("/v1/models").status_code == 401
        assert client.post("/v1/chat/completions").status_code == 401
        client.headers["Authorization"] = "Bearer " + key
        assert client.post("/api/pull").status_code == 404
        assert client.post("/v1/chat/completions", json={"model": "not-allowed", "messages": []}).status_code == 400
        remote = {"type": "image_url", "image_url": {"url": "http://localhost/foo"}}
        assert client.post("/v1/chat/completions", json={"model": "qwen4-prompt",
            "messages": [{"role": "user", "content": [remote]}]}).status_code == 400


def test_volunteer_gateway_never_offers_pairing(tmp_path, monkeypatch):
    monkeypatch.setenv("RUNPOD_POD_ID", "testpod")
    monkeypatch.setenv("AICC_SHARE", "1")
    app = FastAPI()
    pod_pair.register_pairing(app, 8001, "chat", "K"*32, root=tmp_path)
    assert "/v1/pair" not in {route.path for route in app.routes}
    assert not list(tmp_path.rglob("*.png"))


def test_health_is_bound_to_current_pod_and_mount_without_storage_reads(tmp_path, monkeypatch):
    status = tmp_path / "install.json"
    monkeypatch.setenv("AICC_STATUS", str(status))
    monkeypatch.setenv("RUNPOD_POD_ID", "pod-b")
    record = dict(mode="global", connected=True, writable=True, phase="ready", volumeId="gsb_B",
                  mountId=122, mountPath="/new volume", inventory={"vl": {"complete": True}})
    status.write_text(json.dumps({**record, "podId": "pod-a"}))
    assert pod_pair.installation()["installation"] == dict(phase="failed", connected=False, writable=False,
                                                          storageError="disconnected")
    original = Path.read_text
    table = r"122 11 0:12 / /new\040volume rw - fuse remote rw"
    def read(path):
        if path == status:
            return original(path)
        assert str(path) == "/proc/self/mountinfo"
        return table
    monkeypatch.setattr(Path, "read_text", read)
    status.write_text(json.dumps({**record, "podId": "pod-b"}))
    assert pod_pair.installation()["installation"] == record
    for table in (table.replace("new", "old"), table.replace("rw", "ro"), table.replace("122", "111"), ""):
        result = pod_pair.installation()["installation"]
        assert result["phase"] == "failed" and not result["writable"] and not result["connected"]
