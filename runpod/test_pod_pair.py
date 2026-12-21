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


@pytest.mark.parametrize("port,role", [(8000, "chat"), (8001, "combo"), (13001, "studio"), (80, "chat"), (65535, "hyperswap"), (8188, "combo")])
def test_png_and_single_redemption(monkeypatch, tmp_path, port, role, capsys):
    monkeypatch.setenv("RUNPOD_POD_ID", "pod1122")
    token, key = secrets.token_urlsafe(32), secrets.token_urlsafe(36)
    app = FastAPI()
    with patch.object(pod_pair.secrets, "token_urlsafe", return_value=token):
        pod_pair.register_pairing(app, port, role, key, root=tmp_path)
    pair = pod_pair.Pairing("pod1122", port, role, root=tmp_path)
    assert pair.png.read_bytes().startswith(b"\x89PNG")
    assert pair.png.stat().st_mode & 0o777 == 0o600
    output = capsys.readouterr().out + pair.renew.read_text() + pair.state.read_text()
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
        assert not pair.png.exists() and not pair.state.exists()


def test_renewal_expiry(tmp_path):
    pair = pod_pair.Pairing("test-pod", 8000, "chat", root=tmp_path)
    old, fresh = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    with patch.object(pod_pair.secrets, "token_urlsafe", side_effect=[old, fresh]):
        pair.issue()
        pair.issue()
    assert not pair.claim(old)
    assert not pod_pair.Pairing("another", 8000, "chat", root=tmp_path).claim(fresh)
    with patch.object(pod_pair.time, "time", return_value=json.loads(pair.state.read_text())["expires"]):
        assert not pair.claim(fresh)
    assert not pair.png.exists()


def test_chat_proxy_rejects_unauthorized_or_unrelated_requests(monkeypatch):
    monkeypatch.delenv("RUNPOD_POD_ID", raising=False)
    key = secrets.token_urlsafe(32)
    with TestClient(pod_chat.create_app(8000, 11435, "allowed", key)) as client:
        assert client.get("/v1/models").status_code == 401
        assert client.post("/v1/chat/completions").status_code == 401
        client.headers["Authorization"] = "Bearer " + key
        assert client.post("/api/pull").status_code == 404
        assert client.post("/v1/chat/completions", json={"model": "not-allowed", "messages": []}).status_code == 400
        remote = {"type": "image_url", "image_url": {"url": "http://localhost/foo"}}
        assert client.post("/v1/chat/completions", json={"model": "allowed",
            "messages": [{"role": "user", "content": [remote]}]}).status_code == 400
