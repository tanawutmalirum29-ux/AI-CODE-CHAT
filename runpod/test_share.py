"""Exercise the foreground worker over local HTTP, with fake site and model responses."""
import base64
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
import subprocess
import sys
import threading
from unittest.mock import Mock
import uuid

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import share_worker as share
import pod_ports

JPEG = "data:image/jpeg;base64,/9j/2Q=="
LOCAL = "local-secret-" + "X"*32


def test_outbound_share_does_not_need_http_ports_or_kill_other_listeners(monkeypatch):
    monkeypatch.setenv("AICC_SHARE", "1")
    monkeypatch.setattr(pod_ports, "request", lambda *_: pytest.fail("unexpected proxy probe"))
    monkeypatch.setattr(pod_ports.port_cleanup, "release", lambda *_: pytest.fail("unexpected takeover"))
    with socket.socket() as busy:
        busy.bind(("127.0.0.1", 0))
        busy.listen()
        port = busy.getsockname()[1]
        chosen = pod_ports.choose({"AICC_SHARE":"1", "AICC_PORT":str(port)})
        assert 1 <= chosen <= 65535 and port != chosen
        assert busy.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)


def test_keys_are_local_only_and_share_is_explicit(tmp_path, monkeypatch):
    monkeypatch.setattr(share, "__file__", str(tmp_path/"share_worker.py"))
    for name in ["runpod/chat-gateway/api.key","coder/local.key","runpod/hyperswap/api.key",".env"]:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(("IMAGE_API_KEY=" if name==".env" else "") + LOCAL + "\n")
    for profile in share.MODELS:
        assert share.local_key(tmp_path, profile) == LOCAL
    monkeypatch.delenv("AICC_SHARE", raising=False)
    with pytest.raises(ValueError, match="explicit"):
        share.main()
    monkeypatch.setenv("AICC_SHARE", "1")
    monkeypatch.delenv("RUNPOD_POD_ID", raising=False)
    with pytest.raises(ValueError, match="explicit"):
        share.main()
    cmd = ["bash", HERE.parent / "ai-server/install.sh", "--share", "--local"]
    env = dict(AICC_PLAN="1", RUNPOD_POD_ID="testpod")
    assert subprocess.run(cmd,env={**env,"RUNPOD_POD_ID":""}).returncode == 2
    assert subprocess.run(cmd,env={**env,"AICC_MALI_VARIANT":"uncensored"}).returncode == 2
    assert subprocess.run(cmd,env={**env,"AICC_UPSTREAM":"https://example.invalid"}).returncode == 2


def test_ui_and_worker_profiles_match():
    # The Python worker needs no Node runtime on the Pod.
    import re
    source = (HERE.parent / "public/share-profiles.mjs").read_text()
    declared = {k:set(re.findall(r"'(\w+)'",v)) for k,v in
                re.findall(r"\['(\w+)', \['[^']+', (.*?)\]\]",source)}
    assert declared == {k:set(v) for k,v in share.MODELS.items()}


@pytest.mark.parametrize("profile", share.MODELS)
def test_every_profile_checks_the_local_catalog_and_runs_only_fixed_inference(profile,monkeypatch):
    api = share.LocalAPI(profile, 8001, LOCAL)
    api.request = Mock(return_value={"data":[]})
    with pytest.raises(ValueError,match="model unavailable"):
        api.check()
    api.request.return_value = {"data":[{"id":name} for name in share.MODELS[profile].values()]}
    api.check()
    api.request.assert_called_with("/models")
    monkeypatch.setattr(share.time, "sleep", lambda _:None)
    for kind, name in share.MODELS[profile].items():
        task = {"id":str(uuid.uuid4()),"kind":kind,"prompt":"hello","images":[JPEG]*{"vision":1,"swap":2}.get(kind,0),
                "faceConsent":True, "tools":[{}], "url":"https://example.invalid","model":"wrong"}
        api.request.reset_mock()
        if kind=="image" and profile=="duo":
            image_id = str(uuid.uuid4())
            api.request.side_effect = [{"id":image_id,"status":"queued"},
                                       {"status":"completed","expanded":"red cat","report":"แมวสีแดง"},b"sample"]
            header, image = api.infer(task).split(b"\n",1)
            assert json.loads(header)=={"expanded":"red cat","report":"แมวสีแดง"} and image==b"sample"
            assert api.request.call_args_list[0].kwargs["job_key"]=="share-"+task["id"]
            assert [r.args[0] for r in api.request.call_args_list] == [
                "/images/jobs/mali","/images/jobs/"+image_id,"/images/jobs/"+image_id+"/content/0"]
            continue
        if kind=="video":
            video_id = str(uuid.uuid4())
            api.request.side_effect = [{"id":video_id,"status":"queued"},{"status":"completed"},b"sample"]
        else:
            api.request.return_value = {"choices":[{"message":{"content":"sample"}}],
                                        "data":[{"b64_json":base64.b64encode(b"sample").decode()}]}
        assert api.infer(task) == b"sample"
        path, body = api.request.call_args_list[0].args
        if kind=="video":
            assert name.encode() in body and b"640x640" in body and b"example.invalid" not in body
            assert [r.args[0] for r in api.request.call_args_list] == [
                "/videos","/videos/"+video_id,"/videos/"+video_id+"/content"]
        else:
            assert body["model"] == name and "tools" not in body and "url" not in body
            if kind=="image":
                assert path=="/images/generations" and body["size"]=="768x768"
            elif kind=="swap":
                assert path=="/images/face-swap" and body["consent"] and body["source_image"]==JPEG
            else:
                assert path=="/chat/completions" and len(body["messages"])==1 and not body["stream"]
                if kind=="vision":
                    assert body["messages"][0]["content"][1]["image_url"]["url"] == JPEG


@pytest.mark.parametrize("text_only", [False, True])
def test_mali_turn_preserves_job_and_skips_content_for_text(monkeypatch, text_only):
    monkeypatch.setattr(share.time, "sleep", lambda _: None)
    api = share.LocalAPI("duo", 8001, LOCAL)
    job, local_id = str(uuid.uuid4()), str(uuid.uuid4())
    result = {"reply": "ขอรายละเอียดเพิ่มค่ะ"} if text_only else {"expanded": "a bird", "report": "นก"}
    api.request = Mock(side_effect=[
        {"id": local_id, "status": "queued"},
        {"id": local_id, "status": "completed", "image_count": int(not text_only), **result}, b"image"])
    task = {"kind": "image", "id": job, "prompt": "นก", "maliTurn": True, "tools": ["ignore"]}
    header, image = api.infer(task).split(b"\n", 1)
    assert json.loads(header) == result and image == (b"" if text_only else b"image")
    first = api.request.call_args_list[0]
    assert first.args == ("/images/jobs/mali/turn", {"model": share.IMAGE, "prompt": "นก", "size": "1024x1024"})
    assert first.kwargs == {"job_key": "share-" + job}
    assert api.request.call_count == (2 if text_only else 3)


def test_mali_turn_forwards_exactly_one_reference_as_a_file():
    api = share.LocalAPI("duo", 8001, LOCAL)
    task = {"kind": "image", "id": str(uuid.uuid4()), "prompt": "แก้ภาพ", "maliTurn": True,
            "useReference": True, "images": [JPEG]}
    api.request = Mock(return_value={"id": str(uuid.uuid4()), "status": "completed", "image_count": 0, "reply": "ถาม"})
    for change in ({"images": []}, {"images": [JPEG, JPEG]}, {"images": ["file:///tmp/ref"]},
                   {"maliTurn": False}, {"useReference": False}):
        with pytest.raises(ValueError):
            api.infer({**task, **change})
    api.request.assert_not_called()
    api.infer(task)
    path, data = api.request.call_args.args
    assert path == "/images/jobs/mali/turn"
    assert api.request.call_args.kwargs["mime"].startswith("multipart/form-data; boundary=")
    assert b'name="image"; filename="reference.jpg"' in data
    assert b'name="size"\r\n\r\nauto\r\n' in data and "แก้ภาพ".encode() in data
    assert b"\r\n\r\n\xff\xd8\xff\xd9\r\n" in data


def test_direct_phukan_edit_keeps_image_and_returns_raw_bytes():
    api = share.LocalAPI("image", 8001, LOCAL)
    job = str(uuid.uuid4())
    task = {"kind": "image", "id": str(uuid.uuid4()), "prompt": "ปรับสี", "useReference": True, "images": [JPEG]}
    api.request = Mock(side_effect=[{"id": job, "status": "completed"}, b"raw PNG"])
    for patch in ({"images": []}, {"useReference": False}, {"maliTurn": True}):
        with pytest.raises(ValueError):
            api.infer({**task, **patch})
    api.request.assert_not_called()
    assert api.infer(task) == b"raw PNG"
    path, data = api.request.call_args_list[0].args
    assert path == "/images/jobs/edits" and b"\r\n\r\n\xff\xd8\xff\xd9\r\n" in data
    assert api.request.call_args.args == ("/images/jobs/" + job + "/content/0",)


def test_mali_turn_registration_needs_bridge_support():
    api = Mock(profile="duo")
    for supported in (False, True):
        api.check.return_value = [{"id": "qwen4-prompt", "capabilities": ["mali_turn"] if supported else []}]
        session = share.Session(api)
        session.send = Mock(side_effect=[{"action":"joined","id":str(uuid.uuid4())}, {"action":"stop"}, {}])
        session.run()
        assert session.send.call_args_list[0].kwargs.get("maliTurn", False) is supported


def test_rejects_external_inputs_and_unknown_commands():
    for profile, task in [
        ("hyperswap",dict(kind="swap",images=[JPEG,JPEG],prompt="")),
        ("qwen4",dict(kind="vision",images=["https://example.invalid"],prompt="x")),
        ("qwen4",dict(kind="vision",images=["file:///etc/hosts"],prompt="x")),
        ("coder14",dict(kind="tool",prompt="x")),
        ("image",dict(kind="image",prompt="X"*6001)),
    ]:
        api = share.LocalAPI(profile,8001,LOCAL)
        api.request = Mock()
        with pytest.raises((ValueError,KeyError)):
            api.infer(task)
        api.request.assert_not_called()


def test_exchange_over_loopback_separates_credentials_and_limits_response(monkeypatch,capsys):
    job, peer = str(uuid.uuid4()), str(uuid.uuid4())
    events = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):
            pass

        def do_GET(self):
            self.do_POST()

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length",0)))
            events.append((self.path,self.headers["Authorization"],raw))
            if self.path=="/v1/models":
                response = {"data":[{"id":share.MODELS["qwen4"]["chat"]}]}
            elif self.path=="/v1/chat/completions":
                response = {"choices":[{"message":{"content":"hello"}}]}
            elif self.path==share.ROUTE+"/result/"+job:
                response = {"action":"ok"}
            else:
                action = json.loads(raw)["action"]
                response = {"action":"stop"}
                if action=="join":
                    response={"action":"joined","id":peer}
                elif action=="poll" and len(events)==3:
                    response={"action":"run","kind":"chat","id":job,"prompt":"private fixture"}
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(response).encode())

    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        api = share.LocalAPI("qwen4",server.server_port,LOCAL)
        def connect(host,timeout):
            assert host==share.SITE
            return http.client.HTTPConnection("127.0.0.1",server.server_port,timeout=timeout)
        monkeypatch.setattr(http.client,"HTTPSConnection",connect)
        client = share.Session(api)
        try:
            client.run()
        finally:
            server.shutdown()
    assert len(client.token)==43 and client.token!=share.Session(api).token
    assert [e[0] for e in events]==["/v1/models",share.ROUTE,share.ROUTE,"/v1/chat/completions",
                                   share.ROUTE+"/result/"+job,"/v1/models",share.ROUTE,share.ROUTE]
    for path, auth, data in events:
        assert auth=="Bearer "+(LOCAL if path.startswith("/v1") else client.token)
        assert LOCAL.encode() not in data and client.token.encode() not in data
    assert json.loads(events[1][2])==dict(action="join",profile="qwen4",consent=True)
    assert events[4][2]==b"hello" and json.loads(events[-1][2])==dict(action="leave")
    log=capsys.readouterr().out
    assert "private fixture" not in log and LOCAL not in log and client.token not in log
    assert peer[:8] in log


def test_reconnect_no_duplicate_and_failure_redaction(monkeypatch):
    api=Mock(profile="qwen4")
    api.infer.side_effect=Exception(LOCAL)
    client=share.Session(api)
    joined={"action":"joined","id":str(uuid.uuid4())}
    task={"action":"run","id":str(uuid.uuid4())}
    client.send=Mock(side_effect=[joined, share.Unavailable(410), joined, task, {}, {"action":"stop"}, {}])
    monkeypatch.setattr(share.time, "sleep", lambda _:None)
    client.run()
    assert [r.args[0] for r in client.send.call_args_list]==["join","poll","join","poll","fail","poll","leave"]
    assert client.send.call_args_list[4].kwargs=={"id":task["id"]}
    api.infer.assert_called_once()
    client.send=Mock(side_effect=share.Unavailable(401))
    with pytest.raises(RuntimeError):
        client.run()


def test_busy_upload_retries_only_the_result(monkeypatch):
    api = Mock(profile="qwen4")
    api.infer.return_value = b"hello"
    client = share.Session(api)
    client.send = Mock(side_effect=[share.Unavailable(429), {"action":"ok"}])
    monkeypatch.setattr(share.time,"sleep",lambda _:None)
    client.work({"id":str(uuid.uuid4())})
    api.infer.assert_called_once()
    assert len(client.send.call_args_list) == 2
    assert client.send.call_args_list[0] == client.send.call_args_list[1]


def test_duo_focus_requires_explicit_mask_and_one_reference():
    api = share.LocalAPI("duo", 8001, LOCAL)
    task = {"kind": "image", "id": str(uuid.uuid4()), "prompt": "แก้ภาพ", "maliTurn": True, "review": False,
            "useReference": True, "images": [JPEG], "mode": "inpaint", "fictionalAdultOnly": True,
            "mask": "data:image/png;base64,iVBORw0KGgo="}
    api.request = Mock(side_effect=[{"id": str(uuid.uuid4()), "status": "completed", "image_count": 1,
                                     "expanded": "edit"}, b"crop"])
    for change in ({"mask": None}, {"fictionalAdultOnly": False}, {"mode": "direct"}, {"useReference": False},
                   {"maliTurn": False}, {"mask": JPEG}):
        with pytest.raises(ValueError):
            api.infer({**task, **change})
    api.request.assert_not_called()
    assert api.infer(task).endswith(b"\ncrop")
    first = api.request.call_args_list[0]
    assert first.args[0].endswith("/mali/choose") and first.kwargs["options"] == ("inpaint", False)
    assert b'name="mask"; filename="mask.png"' in first.args[1] and b"\x89PNG\r\n\x1a\n" in first.args[1]


def test_shared_length_continues_as_text_only():
    api=share.LocalAPI("coder14", 12456, LOCAL)
    def response(text,finish):
        return {"choices":[{"message":{"content":text},"finish_reason":finish}]}
    api.request=Mock(side_effect=[response("first"+"a"*40,"length"),response("a"*40+"second","stop")])
    result=api.infer({"id":str(uuid.uuid4()),"kind":"code","prompt":"write code","tools":["shell"],"repository":"private"})
    assert result==("first"+"a"*40+"second").encode()
    assert all("tools" not in call.args[1] and "private" not in str(call.args) for call in api.request.call_args_list)


def test_share_reads_same_mali_job_after_disconnect():
    api=share.LocalAPI("duo",12456,LOCAL)
    api.chat_jobs=True
    local=str(uuid.uuid4())
    data=b'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    api.request=Mock(side_effect=[{"id":local},ConnectionResetError(),{"status":"completed"},data])
    assert api.infer({"id":str(uuid.uuid4()),"kind":"chat","prompt":"hi"})==b"hello"
    assert [a.args[0] for a in api.request.call_args_list]==["/chat/jobs"]+["/chat/jobs/"+local]*2+["/chat/jobs/"+local+"/events/0"]
