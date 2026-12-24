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

import mali_process
from fake_comfy import png_bytes
from test_image_jobs import AUTH, BODY, create_app, done, rig, submit, until

DUO = "/v1/images/jobs/mali"
TURN = DUO + "/turn"
HEAD = {**AUTH, "Idempotency-Key": "duo-image-test-1"}

STUB = r'''#!/usr/bin/env python3
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer as HTTPServer
busy = False
from pathlib import Path
assert not os.environ.get("IMAGE_API_KEY")
assert sys.argv[sys.argv.index("--lazy-mode")+1] == "off"
assert sys.argv[sys.argv.index("--load-mode")+1] == "none"
assert sys.argv[sys.argv.index("--override-tensor")+1] == "^(per_layer_)?token_embd[.]weight$=CUDA0"
print("load_tensors: offloaded 42/42 layers to GPU")
print("load_tensors: CUDA0 model buffer size = 28764.89 MiB", flush=True)
class Handler(BaseHTTPRequestHandler):
    def reply(self, body):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        if self.path.startswith("/slots"): return self.reply([{"is_processing":busy}])
        context = int(sys.argv[sys.argv.index("--ctx-size")+1])
        self.reply({"data":[{"id":"qwen4-prompt","meta":{"n_ctx_train":65536}}],
                    "default_generation_settings":{"n_ctx":context if context != 32768 else 8192}})

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-length"])))
        if self.path=="/tokenize": return self.reply({"tokens":[1]*(7500 if "long" in data["content"] else 1)})
        if self.path=="/apply-template": return self.reply({"prompt":str(data["messages"])})
        content = data["messages"][-1]["content"]
        if content == "Reply only OK": return self.reply({"choices":[{"message":{"content":"OK"}}]})
        with Path(__file__).with_name("requests").open("a") as out:
            out.write(json.dumps([os.getpid(),data])+"\n")
        if content == "stalled":
            global busy
            busy = True
            time.sleep(60)
            return
        if data.get("stream"):
            self.send_response(200)
            self.send_header("content-type","text/event-stream")
            self.end_headers()
            for text in ("สวัสดี", "ครับ"):
                frame = {"choices":[{"delta":{"content":text}}], "timings":{"prompt_per_second":11,"predicted_per_second":2.5}}
                self.wfile.write(("data: " + json.dumps(frame) + "\n\n").encode())
                self.wfile.flush()
                if content == "hold": time.sleep(3)
            self.wfile.write(b"data: [DONE]\n\n")
            return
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
    monkeypatch.setattr(mali_process, "gpu_info", lambda _: {"memoryFreeMiB": 46000})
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
        assert 0 < row["metrics"]["generation_seconds"] <= row["metrics"]["processing_seconds"] < row["metrics"]["total_seconds"]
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
        assert mali.alive and len(fake.prompts)==2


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
    monkeypatch.setattr(mali_process, "gpu_info", lambda _: {})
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


@pytest.mark.parametrize("mode, calls, draws", [("prompt", 1, 0), ("chat", 1, 0), ("direct", 0, 1), ("expand", 1, 1)])
def test_select_mode_without_review(duo, mode, calls, draws):
    app, fake, requests = duo
    headers = {**HEAD, "X-Mali-Mode":mode, "X-Mali-Review":"0"}
    with TestClient(app) as client:
        route = DUO + "/choose"
        assert client.post(route, headers={**headers, "X-Mali-Mode":"invalid"}, json=BODY).status_code == 400
        job = client.post(route, headers=headers, json=BODY)
        row = done(client, job.json()["id"])
        assert row["status"] == "completed" and row["image_count"] == draws, row
        assert len(fake.prompts) == draws and not row.get("report")
        assert (len(requests.read_text().splitlines()) if requests.exists() else 0) == calls
        if not draws:
            assert row["reply"]
            assert row["metrics"]["generation_seconds"] == 0
        if mode == "direct":
            assert app.state.service.mali.child is None and row["expanded"] == BODY["prompt"]
            assert client.post(route, headers={**headers, "X-Mali-Review":"1"}, json=BODY).status_code == 409


def test_chat_job_replay_scope_and_timings(duo):
    app, fake, requests = duo
    path = "/v1/chat/jobs"
    body = {"model":"qwen4-prompt", "messages":[{"role":"user","content":"สวัสดี"}]}
    with TestClient(app) as client:
        assert client.post(path, json=body).status_code == 401
        accepted = client.post(path, headers=HEAD, json=body)
        assert accepted.status_code == 202
        id = accepted.json()["id"]
        assert client.post(path, headers=HEAD, json=body).json()["id"] == id
        assert client.post(path, headers=HEAD, json={**body,"temperature":.1}).status_code == 409
        job = path + "/" + id
        assert client.get(job, headers={**HEAD, "X-Bridge-Owner":"other"}).status_code == 404
        data = client.get(job + "/events/0", headers=HEAD).text
        assert "id: 1" in data and "id: 2" in data and "data: [DONE]" in data
        tail = client.get(job + "/events/1", headers=HEAD).text
        assert "id: 1" not in tail and "id: 2" in tail
        assert client.get(job + "/events/3", headers=HEAD).status_code == 400
        assert client.get(job, headers=HEAD).json()["status"] == "completed"
        assert len(requests.read_text().splitlines()) == 1
        live = client.get("/v1/diagnostics?live=1",headers=HEAD).json()["gpuManager"]
        assert live["context"] == 8192 and live["promptTps"] == 11 and live["generationTps"] == 2.5
        assert live["models"][0]["state"] == "READY"
        assert "data: [DONE]" in client.post("/v1/chat/completions", headers=HEAD, json={**body, "stream":True}).text


def test_cancel_live_chat_releases_slot(duo):
    import time
    app, _, _ = duo
    body = {"model":"qwen4-prompt", "messages":[{"role":"user","content":"hold"}]}
    with TestClient(app) as client:
        path = "/v1/chat/jobs"
        id = client.post(path, json=body, headers=HEAD).json()["id"]
        job = path + "/" + id
        deadline = time.monotonic()+8
        while client.get(job,headers=HEAD).json()["cursor"] < 1:
            assert time.monotonic() < deadline
            time.sleep(.02)
        assert client.delete(job, headers=HEAD).json()["status"] == "cancelled"
        body["messages"][0]["content"] = "สวัสดีครับ"
        reply = client.post("/v1/chat/completions", headers=AUTH, json=body)
        assert reply.status_code == 200 and reply.json()["choices"][0]["message"]["content"]
        assert app.state.service.free_slots == 1



def test_local_measurement_reads_completed_frames_only(duo):
    import importlib.util
    spec = importlib.util.spec_from_file_location('mali_probe',Path(__file__).resolve().parents[2]/'benchmark/mali.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    measure, CASES = module.measure, module.CASES
    app, _, _ = duo
    with TestClient(app, headers=AUTH) as client:
        first = measure(client, CASES[0])
        second = measure(client, CASES[1])
        assert not first["ready_before"] and second["ready_before"]
        assert first["receipt_seconds"] <= first["first_text_seconds"] <= first["total_seconds"]
        assert first["loads_during_job"] == 1 and second["loads_during_job"] == 0
        with pytest.raises(ValueError,match="observed VRAM"):
            module.compare([first],[first],1)
        fixture = dict(first,sampled_peak_vram_mib=30000,total_seconds=9)
        assert module.compare([fixture],[dict(fixture,total_seconds=3)],.6)["estimated_job_cost_saved"] == .001
        with pytest.raises(ValueError,match="Different"):
            module.compare([fixture],[dict(fixture,context=65536)],.6)
        assert first["timings"]["prompt_per_second"] == 11
        assert first["timings"]["predicted_n"] is None
        assert "สวัสดี" not in str(first)


def test_context_auto_manual_reuse_and_rollback(duo):
    app, _, requests = duo
    path = "/v1/chat/jobs"
    with TestClient(app) as client:
        def run(policy, key, text="short"):
            body = {"model": "qwen4-prompt", "messages":[{"role":"user", "content":text}], "aicc_context":policy}
            response = client.post(path, headers={**HEAD, "Idempotency-Key":key}, json=body)
            if response.status_code == 400:
                return "invalid"
            job = path + "/" + response.json()["id"]
            stream = client.get(job + "/events/0", headers=HEAD).text
            status = client.get(job, headers=HEAD).json()["status"]
            if status == "completed":
                assert '"aicc_stage": "context"' in stream
            return status
        mali = app.state.service.mali
        assert run("8192", "invalid01") == "invalid"
        assert run("auto", "context01") == "completed" and mali.context == 8192
        pid = mali.child.pid
        assert run("auto", "context02", "long") == "completed" and mali.context == 16384
        assert mali.child.pid != pid
        pid = mali.child.pid
        assert run("auto", "context03") == "completed" and mali.child.pid == pid
        assert run(32768, "context04") == "failed" and mali.context == 16384 and mali.alive
        assert run(131072, "context05") == "failed" and mali.context == 16384 and mali.alive
        assert run(4096, "context06") == "completed" and mali.context == 4096
        assert run(4096, "context07", "long") == "failed"
        assert len(requests.read_text().splitlines()) == 4
        assert "aicc_context" not in requests.read_text()


def test_focus_is_planning_only_then_confirmed_crop_is_strictly_masked(duo):
    app, fake, _ = duo
    route = DUO + "/choose"
    plan = {"prompt": "paint it blue", "crop": [80, 100, 820, 760],
            "polygons": [[[180, 320], [500, 320], [480, 550], [200, 540]]]}
    complete = app.state.service.mali.complete = AsyncMock(return_value={"tool_calls": [{
        "type": "function", "function": {"name": "select_edit_region", "arguments": json.dumps(plan)}}]})
    src = ("photo.png", png_bytes((190, 30, 10)), "image/png")
    focus = {**HEAD, "X-Mali-Mode": "focus"}
    edit = {**HEAD, "Idempotency-Key": "edit-focus-001", "X-Mali-Mode": "inpaint", "X-Fictional-Adult-Only": "1"}
    mask = Image.new("L", (64, 64))
    mask.paste(255, (18, 20, 49, 45))
    out = io.BytesIO()
    mask.save(out, "PNG")
    inputs = {"image": src, "mask": ("mask.png", out.getvalue(), "image/png")}
    with TestClient(app) as client:
        assert client.post(route, headers=focus, json=BODY).status_code == 400
        assert client.post(route, headers=focus, data=BODY, files=inputs).status_code == 400
        assert client.post(route, headers=edit, data=BODY, files={"image": src}).status_code == 400
        assert client.post(route, headers={**edit, "X-Fictional-Adult-Only": "0"}, data=BODY, files=inputs).status_code == 400
        for bad in (png_bytes((0, 0, 0)), png_bytes((255, 255, 255)), png_bytes(size=(32, 64)), png_bytes()):
            assert client.post(route, headers=edit, data=BODY, files={**inputs, "mask": ("x.png", bad)}).status_code == 400
        job = client.post(route, headers=focus, data=BODY, files={"image": src})
        row = done(client, job.json()["id"])
        assert json.loads(row["reply"]) == plan and row["image_count"] == 0 and not fake.prompts
        assert complete.await_args.kwargs["tools"][0]["function"]["name"] == "select_edit_region"
        assert complete.await_args.args[0][-1]["content"][1]["type"] == "image_url"
        job = client.post(route, headers=edit, data=BODY, files=inputs)
        row = done(client, job.json()["id"])
        assert row["status"] == "completed" and row["image_count"] == 1, row
        assert complete.await_count == 1
        graph, = fake.prompts.values()
        assert graph["3"]["inputs"]["image2"] == ["9", 0]
        assert graph["9"]["inputs"]["image"] in fake.uploads
        with Image.open(io.BytesIO(client.get(f"{route.split('/mali')[0]}/{row['id']}/content/0", headers=AUTH).content)) as result:
            assert result.size == (64, 64)
            for y in range(64):
                for x in range(64):
                    assert (result.getpixel((x, y)) != (190, 30, 10)) == bool(mask.getpixel((x, y)))


def test_focus_invalid_calls_cannot_trigger_paint():
    from mali_runtime import focus_reply
    plan = {"prompt": "edit here", "crop": [50, 50, 900, 900], "polygons": [[[100, 100], [200, 250], [200, 100]]]}
    for changes in ({"polygons": []}, {"prompt": ""}, {"crop": [190, 40, 250, 300]}, {"polygons": [[[1, 1]]]},
                    {"polygons": [[[100, 100], [200, 200], [300, 300]]]}, {"url": "https://example.org"}):
        with pytest.raises(ValueError):
            focus_reply({"tool_calls": [{"type": "function", "function": {
                "name": "select_edit_region", "arguments": json.dumps({**plan, **changes})}}]})


def test_no_progress_even_with_healthy_process(duo, monkeypatch):
    import mali_watch
    app, _, requests = duo
    monkeypatch.setattr(mali_watch, "SHORT_IDLE", .45)
    monkeypatch.setattr(mali_watch, "POLL", .05)
    monkeypatch.setattr(mali_watch, "DRAIN", .1)
    monkeypatch.setattr(mali_watch, "sample", lambda _: {"gpuPercent": 0})
    body = {"model":"qwen4-prompt","messages":[{"role":"user","content":"stalled"}]}
    with TestClient(app) as client:
        path = "/v1/chat/jobs"
        job = path + "/" + client.post(path, json=body, headers=HEAD).json()["id"]
        stream = client.get(job+"/events/0", headers=HEAD).text
        assert '"stalled"' in stream and '"recovering"' in stream
        assert client.get(job, headers=HEAD).json()["status"] == "failed"
        mali = app.state.service.mali
        assert mali.gpu.metrics["recoveries"] == 1 and mali.gpu.metrics["zeroGpuSamples"] >= 2
        assert mali.child.pid != json.loads(requests.read_text())[0]
        assert mali.alive and mali.gpu.models["qwen4-prompt"] == "READY"
        assert app.state.service.free_slots == 1


def test_twenty_chats_and_ipad(duo, monkeypatch):
    import subprocess
    app, _, requests = duo
    monkeypatch.setenv("AICC_RUN_ID", "fixture")
    monkeypatch.setattr("mali_watch.sample", lambda _: {"gpuPercent":0, "vramFreeMiB":16000, "ramAvailableBytes":2**35})
    with TestClient(app) as client:
        script = Path(__file__).parents[2] / "recover.sh"
        for turn in range(20):
            if turn in (0, 10):
                msg = subprocess.check_output(["bash","-s","--","duo"],input=script.read_bytes(),timeout=10).decode()
                assert "พร้อมใช้งาน" in msg and "must-not-reach-llama" not in msg
            headers = {**HEAD, "X-Bridge-Owner": f"chat-{turn%3}", "Idempotency-Key":f"greeting-{turn}"}
            body = {"model":"qwen4-prompt","messages":[{"role":"user","content":"สวัสดีครับ"}]}
            path = "/v1/chat/jobs"
            job = path + "/" + client.post(path, json=body, headers=headers).json()["id"]
            frames = client.get(job+"/events/0", headers=headers).text
            assert '"waiting_first"' in frames and '"generating"' in frames
            assert client.get(job, headers=headers).json()["status"] == "completed"
        calls = [json.loads(line) for line in requests.read_text().splitlines()]
        assert len(calls) == 20 and len({pid for pid, _ in calls}) == 1
        assert app.state.service.gpu.metrics["firstTokenSeconds"] is not None


def test_cold_fixed_64k_loads_only_once_and_auto_keeps_it(duo):
    app, _, requests = duo
    with TestClient(app) as client:
        for policy, key in [(65536, "cold64k01"), ("auto", "cold64k02")]:
            response = client.post("/v1/chat/jobs", headers={**HEAD, "Idempotency-Key":key}, json={
                "model":"qwen4-prompt", "messages":[{"role":"user","content":"ต่อ"}], "aicc_context":policy})
            path = "/v1/chat/jobs/" + response.json()["id"]
            stream = client.get(path + "/events/0", headers=HEAD).text
            assert '"tokens": 65536' in stream and "data: [DONE]" in stream
            assert client.get(path, headers=HEAD).json()["status"] == "completed"
        live = client.get("/v1/diagnostics?live=1", headers=HEAD).json()["gpuManager"]
        assert live["context"] == 65536 and live["loadCount"] == 1
        assert len({json.loads(req)[0] for req in requests.read_text().splitlines()}) == 1
        if Path("/proc/self/status").exists():
            assert live["models"][0]["rssAnonBytes"] > 0
