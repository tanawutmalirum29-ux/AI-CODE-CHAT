"""Simulate the handoff on a busy 24 GiB card. No GPU or Runpod calls."""
import asyncio
import json
from pathlib import Path
import sys
import time
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from comfy_client import ComfyClient
from errors import BridgeError
from main import create_app
from settings import Settings


def test_combo_waits_for_both_runtimes(monkeypatch, tmp_path):
    monkeypatch.setenv("RUNPOD_COMBO", "1")
    config = tmp_path / "models.json"
    config.write_text(json.dumps({"models": [{"id": "test-sdxl", "checkpoint": "test.safetensors"}]}))
    settings = Settings(api_key="x"*32, models_config=config, job_dir=tmp_path / "jobs",
                        port=8000, ollama_port=43210)
    comfy = ComfyClient(settings.comfy_url)
    comfy.queue_state = AsyncMock(return_value={"queue_running": [], "queue_pending": []})
    comfy._json = lambda *args, **kwargs: {}
    events = []

    async def stats():
        allocated = 23 if "comfy" not in events else 0
        events.append("comfy")
        return {"devices": [{"type": "cuda", "torch_vram_total": 24*1024**3,
                             "torch_vram_free": (24-allocated)*1024**3}]}
    comfy.system_stats = stats

    def ollama(request):
        assert request.url.port == 43210
        path = request.url.path
        events.append(path)
        if path == "/api/ps":
            return httpx.Response(200, json={"models": []})
        if path == "/api/show":
            assert json.loads(request.content)["model"] == "wut-friend"
            return httpx.Response(200, json={"model_info": {
                "general.architecture": "example", "example.context_length": 65536}})
        if path == "/api/generate":
            assert json.loads(request.content)["keep_alive"] == 0
            return httpx.Response(200, json={"done": True})
        assert path == "/v1/chat/completions"
        assert 64000 < json.loads(request.content)["max_tokens"] < 65536
        assert json.loads(request.content)["reasoning_effort"] == "none"
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(ollama), **kw))
    app = create_app(settings, comfy=comfy)
    with TestClient(app) as web:
        res = web.post("/v1/chat/completions", json={"model": "wut-friend", "messages": []},
                       headers={"Authorization": "Bearer " + settings.api_key})
        assert res.status_code == 200, res.text
        assert events == ["/api/ps", "comfy", "comfy", "/api/show", "/api/ps", "/v1/chat/completions", "/api/generate"]
        assert app.state.service.free_slots == 1


def test_combo_refuses_to_load_image_over_resident_vl(monkeypatch, tmp_path):
    from service import ImageService
    monkeypatch.setenv("RUNPOD_COMBO", "1")
    settings = Settings(api_key="x"*32, job_dir=tmp_path)
    comfy = ComfyClient(settings.comfy_url)
    comfy.queue_state = AsyncMock(return_value={"queue_running": [], "queue_pending": []})
    svc = ImageService(settings, comfy, "model", {})
    client = httpx.AsyncClient
    mock = httpx.MockTransport(lambda req: httpx.Response(200, json={"models": [{"model": "wut-friend"}]}))
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=mock, **kw))
    with pytest.raises(BridgeError) as err:
        asyncio.run(svc.acquire_gpu_slot(time.monotonic()))
    assert err.value.code == "model_unload_timeout"
    assert svc.free_slots == 1
