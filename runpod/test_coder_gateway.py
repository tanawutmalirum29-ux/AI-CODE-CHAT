import json
from pathlib import Path
import sys
from unittest.mock import patch
import secrets

import httpx
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))
from coder_gateway import create_app
from bridge import pod_pair

def test_coder_gateway_private_models_and_tool_stream(tmp_path, monkeypatch):
    monkeypatch.setenv("AICC_WORKSPACE_QR", "0")
    model, key = "qwen3-coder-next-80b", "k" * 43
    app = create_app(8001, 18175, model, key, root=tmp_path, pod="testpod")
    token = secrets.token_urlsafe(32)
    with patch.object(pod_pair.secrets, "token_urlsafe", return_value=token):
        pod_pair.Pairing("testpod", 8001, "chat", root=tmp_path).issue()
    def upstream(request):
        assert request.url.host == "127.0.0.1"
        assert request.headers["authorization"] == "Bearer " + key
        if request.url.path == "/v1/models":
            return httpx.Response(200, json={"data":[{"id":model,"meta":{"n_ctx_train":32768}}]})
        assert request.url.path == "/v1/chat/completions"
        assert json.loads(request.content)["tools"][0]["function"]["name"] == "read"
        return httpx.Response(200, content=b"data: [DONE]\n\n", headers={"content-type":"text/event-stream"})
    real = httpx.AsyncClient
    with TestClient(app) as client, patch("coder_gateway.httpx.AsyncClient", side_effect=lambda **kw: real(transport=httpx.MockTransport(upstream), **kw)):
        assert client.get("/v1/models").status_code == 401
        cred = client.post("/v1/pair", headers={"Authorization":"Pair "+token})
        assert cred.json()["key"] == key
        assert client.post("/v1/pair", headers={"Authorization":"Pair "+token}).status_code == 401
        headers={"Authorization":"Bearer "+key}
        assert client.get("/v1/models", headers=headers).json()["data"][0]["type"] == "chat"
        assert client.post("/v1/commands", headers=headers).status_code == 404
        body={"model":model,"messages":[{"role":"user","content":"read"}],"tools":[{"type":"function","function":{"name":"read"}}],"stream":True}
        assert client.post("/v1/chat/completions", headers=headers,json=body).text == "data: [DONE]\n\n"
