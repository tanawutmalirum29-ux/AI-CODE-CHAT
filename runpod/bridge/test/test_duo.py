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
from fake_comfy import png_bytes
from test_image_jobs import AUTH, BODY, create_app, done, rig, submit, until

DUO = "/v1/images/jobs/mali"
TURN = DUO + "/turn"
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
            out.write(json.dumps([os.getpid(),data])+"\n")
        if data.get("tools"):
            if (content[0]["text"] if isinstance(content,list) else content) == "ขอไอเดีย ยังไม่ต้องวาด":
                return self.reply({"choices":[{"finish_reason":"stop","message":{"content":"ลองใช้สีน้ำค่ะ"}}]})
            call = {"type":"function","id":"call_1","function":{"name":"generate_image",
                    "arguments":json.dumps({"prompt":"a lighthouse, watercolor on paper"})}}
            return self.reply({"choices":[{"finish_reason":"tool_calls","message":{"content":None,"tool_calls":[call]}}]})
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
    dummy = SimpleNamespace(size=binary.stat().st_size, path=binary.relative_to(tmp_path))
    monkeypatch.setattr(storage,"catalog",lambda:{"qwen4":[dummy]*4})
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port = sock.getsockname()[1]
    app = create_app(replace(settings, ollama_port=port))
    return app, fake, binary.with_name("requests")


@pytest.mark.parametrize("route", [DUO, TURN])
def test_gpu_handoff_review_and_chat(duo, route):
    app, fake, requests = duo
    mali = app.state.service.mali
    fake.delay = .6
    with TestClient(app) as client:
        models = client.get("/v1/models",headers=AUTH).json()["data"]
        assert {m["id"] for m in models} == {"qwen4-prompt", BODY["model"]}
        assert client.post(route, json=BODY).status_code == 401
        assert client.post(route, json={**BODY, "n":2}, headers=HEAD).status_code == 400
        job_id = client.post(route, headers=HEAD, json={**BODY, "tools":["other"], "messages":["private"]}).json()["id"]
        until(client, job_id, lambda _: bool(fake.prompts))
        assert mali.child is None and not mali.pid_file.exists()
        assert "a lighthouse, watercolor on paper" in json.dumps(fake.prompts)
        assert client.post(route, headers=HEAD, json=BODY).json()["id"] == job_id
        assert client.post(TURN if route == DUO else DUO, headers=HEAD, json=BODY).status_code == 409
        assert submit(client,HEAD["Idempotency-Key"]).status_code == 409
        row = done(client, job_id)
        assert row["status"]=="completed" and row["report"]=="blue image", row
        assert row["metrics"]["vram_free_after_mali_mib"]==46000
        assert row["expanded"]=="a lighthouse, watercolor on paper"
        first, second = [json.loads(line) for line in requests.read_text().splitlines()]
        assert first[0]!=second[0] and mali.child.pid==second[0]
        assert first[1]["messages"][1] == {"role": "user", "content": BODY["prompt"]}
        assert "private" not in json.dumps(first[1])
        messages = second[1]["messages"]
        assert "tools" not in second[1]
        if route == TURN:
            assert first[1]["tool_choice"] == "auto" and not first[1]["parallel_tool_calls"]
            assert [t["function"]["name"] for t in first[1]["tools"]] == ["generate_image"]
            assert [m["role"] for m in messages] == ["system", "user", "assistant", "tool", "user"]
            assert messages[1]["content"] == BODY["prompt"]
            call, = messages[2]["tool_calls"]
            assert call["id"] == messages[3]["tool_call_id"] == "call_1"
            assert json.loads(call["function"]["arguments"]) == {"prompt": row["expanded"]}
        else:
            assert "tools" not in first[1]
        uri = messages[-1]["content"][1]["image_url"]["url"]
        with Image.open(io.BytesIO(base64.b64decode(uri.split(",")[1]))) as preview:
            assert preview.size == (64,64) and preview.getpixel((1,1))[2]>195
        assert len(fake.prompts)==1 and len(fake.free_calls)>=2
        assert client.get("/v1/images/jobs/"+job_id, headers={**AUTH,"X-Bridge-Owner":"other"}).status_code==404
        chat = {"model":"qwen4-prompt","messages":[{"role":"user","content":"hello"}]}
        assert client.post("/v1/chat/completions",headers=AUTH,json=chat).status_code==200
        assert mali.child.pid==second[0]  # Already awake after the visual review.
        assert done(client,submit(client).json()["id"])["status"]=="completed"
        assert mali.child is None and len(fake.prompts)==2


def test_turn_passes_reference_pixels_to_mali_and_phukan(duo):
    app, fake, requests = duo
    source = png_bytes((210, 30, 10), (80, 48))
    data = {"prompt": "เปลี่ยนภาพนี้เป็นสีน้ำ ให้เก็บประภาคารเดิมไว้", "size": "auto"}
    files = {"image": ("source.png", source, "image/png")}
    with TestClient(app) as client:
        job_id = client.post(TURN, headers=HEAD, data=data, files=files).json()["id"]
        row = done(client, job_id)
        assert row["status"] == "completed" and row["report"] == "blue image", row
        assert client.post(TURN, headers=HEAD, data=data, files=files).json()["id"] == job_id
        other = {"image": ("source.png", png_bytes(), "image/png")}
        assert client.post(TURN, headers=HEAD, data=data, files=other).status_code == 409
        first, second = [json.loads(line) for line in requests.read_text().splitlines()]
        original = first[1]["messages"][1]["content"]
        assert original[0]["text"] == data["prompt"] and first[0] != second[0]
        assert second[1]["messages"][1]["content"] == original
        for content, channel in [(original, 0), (second[1]["messages"][-1]["content"], 2)]:
            uri = content[1]["image_url"]["url"]
            with Image.open(io.BytesIO(base64.b64decode(uri.split(",")[1]))) as preview:
                assert preview.getpixel((1, 1))[channel] > 195
        graph, = fake.prompts.values()
        assert graph["3"]["inputs"]["image1"] == ["8", 0]
        assert graph["3"]["inputs"]["prompt"] == row["expanded"]
        assert graph["8"]["class_type"] == "LoadImage"
        with Image.open(io.BytesIO(fake.uploads[graph["8"]["inputs"]["image"]])) as image:
            assert image.getpixel((1, 1))[:3] == (210, 30, 10) and image.width > image.height


def test_invalid_references_never_generate_from_text(duo):
    app, fake, requests = duo
    image = ("image", ("photo.png", png_bytes(), "image/png"))
    with TestClient(app) as client:
        for route, files in [(DUO, [image]), (TURN, [image, image]), (TURN, [image, ("mask", image[1])]),
                             (TURN, [("image", ("broken.png", b"broken"))]), (TURN, [("other", image[1])])]:
            response = client.post(route, headers=HEAD, data=BODY, files=files)
            assert 400 <= response.status_code < 500
        assert client.post(TURN, headers=HEAD, json={**BODY, "images": []}).status_code == 415
        assert not fake.prompts and not requests.exists()


@pytest.mark.parametrize("with_source", [False, True])
def test_mali_can_reply_without_starting_phukan(duo, with_source):
    app, fake, requests = duo
    fake.unavailable_nodes.add("SaveImage")
    body = {"prompt": "ขอไอเดีย ยังไม่ต้องวาด"}
    options = {"json": body}
    if with_source:
        photo = io.BytesIO()
        Image.new("RGBA", (48, 48), (0, 0, 0, 0)).save(photo, "PNG")
        options = {"data": body, "files": {"image": ("clear.png", photo.getvalue(), "image/png")}}
    with TestClient(app) as client:
        job_id = client.post(TURN, headers=HEAD, **options).json()["id"]
        row = done(client, job_id)
        assert row["status"] == "completed" and row["reply"] == "ลองใช้สีน้ำค่ะ"
        assert row["image_count"] == row["metrics"]["image_count"] == 0
        assert not row["result_available"] and "expanded" not in row and "report" not in row
        assert client.get(f"/v1/images/jobs/{job_id}/content/0", headers=AUTH).status_code == 404
        assert client.post(TURN, headers=HEAD, **options).json()["reply"] == row["reply"]
        assert app.state.service.mali.child and not fake.prompts and len(requests.read_text().splitlines()) == 1
        if with_source:
            content = json.loads(requests.read_text())[1]["messages"][1]["content"]
            url = content[1]["image_url"]["url"]
            with Image.open(io.BytesIO(base64.b64decode(url.split(",")[1]))) as preview:
                assert preview.getpixel((1, 1)) == (255, 255, 255)


def test_malformed_tools_never_start_generation(duo):
    app, fake, _ = duo
    call = {"type": "function", "id": "call_1", "function": {"name": "generate_image", "arguments": '{"prompt":"sky"}'}}
    cases = [[call, call], [{**call, "function": {**call["function"], "name": "run"}}]]
    for args in ("invalid", '{"prompt":" "}', '{"prompt":"sky","n":3}', json.dumps({"prompt": "a" * 4201})):
        cases.append([{**call, "function": {"name": "generate_image", "arguments": args}}])
    with TestClient(app) as client:
        for i, calls in enumerate(cases):
            app.state.service.mali.complete = AsyncMock(return_value={"tool_calls": calls, "content": "private"})
            headers = {**HEAD, "Idempotency-Key": f"bad-call-{i}"}
            job_id = client.post(TURN, headers=headers, json=BODY).json()["id"]
            row = done(client, job_id)
            assert row["status"] == "failed" and row["error"]["code"] == "mali_turn"
            assert "private" not in json.dumps(row)
        assert not fake.prompts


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


def test_tool_call_after_receiving_image_cannot_draw_again(duo):
    app, fake, _ = duo
    call = {"type": "function", "id": "call_a", "function": {"name": "generate_image", "arguments": '{"prompt":"sky"}'}}
    complete = app.state.service.mali.complete = AsyncMock(return_value={"tool_calls": [call]})
    with TestClient(app) as client:
        job_id = client.post(TURN, headers=HEAD, json=BODY).json()["id"]
        row = done(client, job_id)
        assert row["status"] == "completed" and row["reviewWarning"] and not row["report"]
        assert row["result_available"] and len(fake.prompts) == 1
        assert complete.await_count == 2 and "tools" not in complete.await_args.kwargs
        assert client.get(f"/v1/images/jobs/{job_id}/content/0", headers=AUTH).content.startswith(b"\x89PNG")


def test_restart_before_paint_reuses_persisted_tool_call(duo):
    app, fake, requests = duo

    async def pending(*_):
        await asyncio.sleep(60)

    app.state.service._workflow_schemas = pending
    with TestClient(app) as client:
        source = {"image": ("photo.png", png_bytes((210, 30, 10)), "image/png")}
        job_id = client.post(TURN, headers=HEAD, data=BODY, files=source).json()["id"]
        until(client, job_id, lambda _: app.state.image_jobs.store.get(job_id).get("call_id") == "call_1")
        assert not fake.prompts
    restarted = create_app(app.state.service.s)
    with TestClient(restarted) as client:
        row = done(client, job_id)
        assert row["report"] == "blue image" and len(fake.prompts) == 1
        graph, = fake.prompts.values()
        assert graph["3"]["inputs"]["image1"] == ["8", 0]
        first, final = [json.loads(line)[1] for line in requests.read_text().splitlines()]
        assert "tools" in first and final["messages"][3]["tool_call_id"] == "call_1"
        assert final["messages"][1]["content"] == first["messages"][1]["content"]
        assert first["messages"][1]["content"][1]["type"] == "image_url"


def test_plain_image_install_rejects_duo(rig):
    fake, settings = rig
    with TestClient(create_app(settings)) as client:
        assert client.post(DUO, headers=HEAD, json=BODY).status_code==409
        assert client.post(TURN, headers=HEAD, json=BODY).status_code==409
        assert not fake.prompts


@pytest.mark.parametrize("route", [DUO, TURN])
def test_restart_after_saving_only_retries_review(duo, route):
    app, fake, _ = duo

    async def pending(*_):
        await asyncio.sleep(60)

    app.state.service.mali.review = pending
    with TestClient(app) as client:
        job_id = client.post(route, headers=HEAD, json=BODY).json()["id"]
        until(client, job_id, lambda row: row["stage"]=="reviewing")
    restarted = create_app(app.state.service.s)
    restarted.state.service.mali.expand = AsyncMock(side_effect=AssertionError("repeated expansion"))
    restarted.state.service.mali.plan = AsyncMock(side_effect=AssertionError("repeated call"))
    restarted.state.service.mali.review = AsyncMock(return_value="recovered")
    with TestClient(restarted) as client:
        row = done(client, job_id)
        assert row["report"]=="recovered" and len(fake.prompts)==1
        restarted.state.service.mali.expand.assert_not_called()
        restarted.state.service.mali.plan.assert_not_called()
        if route == TURN:
            assert restarted.state.service.mali.review.await_args.args[2:] == ("call_1", row["expanded"], None)
