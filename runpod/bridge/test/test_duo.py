"""Real HTTP, process lifecycle, and SQLite journal with tiny simulated CPU models."""
import asyncio
import base64
import io
import json
from dataclasses import replace
from pathlib import Path
import socket
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import mali_runtime
from test_image_jobs import AUTH, BODY, create_app, done, rig, submit, until

DUO = "/v1/images/jobs/mali"
HEAD = {**AUTH, "Idempotency-Key": "duo-image-test-1"}

STUB = r'''#!/usr/bin/env python3
import json, os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
assert not os.environ.get("IMAGE_API_KEY")
class Handler(BaseHTTPRequestHandler):
    def reply(self, body):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        self.reply({"data":[{"id":"qwen4-prompt"}],"default_generation_settings":{"n_ctx":8192}})

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-length"])))
        if self.path=="/tokenize": return self.reply({"tokens":[1]})
        if self.path=="/apply-template": return self.reply({"prompt":"prompt"})
        content = data["messages"][-1]["content"]
        with Path(__file__).with_name("requests").open("a") as out:
            out.write(json.dumps([os.getpid(),content])+"\n")
        text = "a lighthouse, watercolor on paper" if isinstance(content,str) else "blue image"
        self.reply({"choices":[{"message":{"content":text}}]})
HTTPServer(("127.0.0.1",int(sys.argv[sys.argv.index("--port")+1])),Handler).serve_forever()
'''


@pytest.fixture
def duo(rig, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2]))
    import storage
    fake, settings = rig
    monkeypatch.setenv("AICC_PROFILE", "duo")
    monkeypatch.setenv("AICC_LOCAL_ROOT", str(tmp_path))
    monkeypatch.setenv("IMAGE_API_KEY", "must-not-reach-llama")
    monkeypatch.setattr(mali_runtime, "gpu_info", lambda _: {"memoryFreeMiB": 46000})
    binary = tmp_path / "runpod/qwen4-prompt/build-b13005-89/bin/llama-server"
    binary.parent.mkdir(parents=True)
    binary.write_text(STUB)
    binary.chmod(0o700)
    (tmp_path / "runpod/pids").mkdir()
    (tmp_path / "runpod/qwen4-prompt/duo-fit").write_text("89 2048\n")
    dummy = SimpleNamespace(size=len(STUB), path=binary.relative_to(tmp_path))
    monkeypatch.setattr(storage,"catalog",lambda:{"qwen4":[dummy]*4})
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port = sock.getsockname()[1]
    app = create_app(replace(settings, ollama_port=port))
    return app, fake, binary.with_name("requests")


def test_gpu_handoff_review_and_chat(duo):
    app, fake, requests = duo
    mali = app.state.service.mali
    fake.delay = .6
    with TestClient(app) as client:
        models = client.get("/v1/models",headers=AUTH).json()["data"]
        assert {m["id"] for m in models} == {"qwen4-prompt", BODY["model"]}
        assert client.post(DUO, json=BODY).status_code == 401
        assert client.post(DUO, json={**BODY, "n":2}, headers=HEAD).status_code == 400
        job_id = client.post(DUO, headers=HEAD, json=BODY).json()["id"]
        until(client, job_id, lambda _: bool(fake.prompts))
        assert mali.child is None and not mali.pid_file.exists()
        assert "a lighthouse, watercolor on paper" in json.dumps(fake.prompts)
        assert client.post(DUO, headers=HEAD, json=BODY).json()["id"] == job_id
        assert submit(client,HEAD["Idempotency-Key"]).status_code == 409
        row = done(client, job_id)
        assert row["status"]=="completed" and row["report"]=="blue image", row
        assert row["metrics"]["vram_free_after_mali_mib"]==46000
        assert row["expanded"]=="a lighthouse, watercolor on paper"
        first, second = [json.loads(line) for line in requests.read_text().splitlines()]
        assert first[0]!=second[0] and mali.child.pid==second[0] and first[1]==BODY["prompt"]
        uri = second[1][1]["image_url"]["url"]
        with Image.open(io.BytesIO(base64.b64decode(uri.split(",")[1]))) as preview:
            assert preview.size == (64,64) and preview.getpixel((1,1))[2]>195
        assert len(fake.prompts)==1 and len(fake.free_calls)>=2
        assert client.get("/v1/images/jobs/"+job_id, headers={**AUTH,"X-Bridge-Owner":"other"}).status_code==404
        chat = {"model":"qwen4-prompt","messages":[{"role":"user","content":"hello"}]}
        assert client.post("/v1/chat/completions",headers=AUTH,json=chat).status_code==200
        assert mali.child.pid==second[0]  # Already awake after the visual review.
        assert done(client,submit(client).json()["id"])["status"]=="completed"
        assert mali.child is None and len(fake.prompts)==2


def test_gpu_unknown_never_generates(duo,monkeypatch):
    app, fake, _ = duo
    monkeypatch.setattr(mali_runtime, "gpu_info", lambda _: {})
    with TestClient(app) as client:
        row = done(client,client.post(DUO, headers=HEAD, json=BODY).json()["id"])
        assert row["error"]["code"]=="gpu_unknown" and not fake.prompts


def test_review_failure_keeps_real_image(duo):
    app, fake, _ = duo
    app.state.service.mali.review = AsyncMock(side_effect=RuntimeError("private upstream detail"))
    with TestClient(app) as client:
        job_id = client.post(DUO, headers=HEAD, json=BODY).json()["id"]
        row = done(client,job_id)
        assert row["status"]=="completed" and not row["report"] and row["reviewWarning"]
        assert "private upstream" not in json.dumps(row)
        assert client.get("/v1/images/jobs/"+job_id+"/content/0",headers=AUTH).content.startswith(b"\x89PNG")
        assert len(fake.prompts)==1


def test_plain_image_install_rejects_duo(rig):
    fake, settings = rig
    with TestClient(create_app(settings)) as client:
        assert client.post(DUO, headers=HEAD, json=BODY).status_code==409
        assert not fake.prompts


def test_restart_after_saving_only_retries_review(duo):
    app, fake, _ = duo

    async def pending(*_):
        await asyncio.sleep(60)

    app.state.service.mali.review = pending
    with TestClient(app) as client:
        job_id = client.post(DUO, headers=HEAD, json=BODY).json()["id"]
        until(client, job_id, lambda row: row["stage"]=="reviewing")
    restarted = create_app(app.state.service.s)
    restarted.state.service.mali.expand = AsyncMock(side_effect=AssertionError("repeated expansion"))
    restarted.state.service.mali.review = AsyncMock(return_value="recovered")
    with TestClient(restarted) as client:
        row = done(client, job_id)
        assert row["report"]=="recovered" and len(fake.prompts)==1
        restarted.state.service.mali.expand.assert_not_called()
