"""Exercise runtime probes and the authenticated gateway against local HTTP."""
import http.server
import json
from pathlib import Path
import sys
import threading

from fastapi.testclient import TestClient
import pytest

ROOT = Path(__file__).parent
sys.path.insert(0, str(ROOT / "bridge"))
from chat_runtime import validate_media
from pod_chat import create_app, apply_mali_prompt

@pytest.mark.parametrize("model", ["qwen4-prompt"])
def test_private_gateway_forwards_both_inline_files_without_switch_or_retry(model, monkeypatch):
    requests = []

    class API(http.server.BaseHTTPRequestHandler):
        def reply(self, body, code=200):
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def do_GET(self):
            self.reply({"/props": {"default_generation_settings": {"n_ctx": 32768}},
                        "/v1/models": {"data": [{"id": model}]}}[self.path])

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            assert self.path == "/v1/chat/completions"
            requests.append(body)
            self.reply({"error": "rejected by upstream"}, 422)

    monkeypatch.delenv("RUNPOD_POD_ID", raising=False)
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), API) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with TestClient(create_app(8000, server.server_port, model, "local-key")) as client:
                client.headers["Authorization"] = "Bearer local-key"
                parts = [{"type": kind, kind: {"url": f"data:{mime};base64,YQ=="}}
                         for kind, mime in [("image_url", "image/png"), ("video_url", "video/mp4")]]
                response = client.post("/v1/chat/completions", json={"model": model,
                    "messages": [{"role": "user", "content": parts}], "max_tokens": 65536})
                assert response.status_code == 422
                assert len(requests) == 1
                assert ("มะลิ" in str(requests[0]["messages"])) == (model == "qwen4-prompt")
                assert requests[0]["model"] == model and requests[0]["messages"][-1]["content"] == parts
                assert 0 < requests[0]["max_tokens"] < 32768
                with pytest.raises(ValueError):
                    validate_media([{"content": [{"type": "video_url", "video_url": {"url": "http://localhost"}}]}])
        finally:
            server.shutdown()
            thread.join()


def test_resource_check_compares_actual_frame_count_and_free_memory(tmp_path):
    from errors import BridgeError
    from resource_manager import media_plan, model_resource_info, GIB
    from video_models import VideoModelSpec
    spec = VideoModelSpec("demo", "Demo", "d.gguf", "t.gguf", "v.gguf")
    for folder, filename in [("diffusion_models", "d.gguf"), ("text_encoders", "t.gguf"), ("vae", "v.gguf")]:
        (tmp_path / folder).mkdir()
        (tmp_path / folder / filename).write_bytes(b"weights")
    assert model_resource_info(spec, [tmp_path / "checkpoints"])["sizeBytes"] == 21
    plan = {"resources": {"ram": {"availableBytes": 4 * GIB}, "gpu": {"memoryFreeMiB": 768}},
            "reserve_vram_gib": 0.5, "ram_reserve_bytes": GIB}
    assert media_plan(plan, 1280, 720)["release_cache"] is False
    assert media_plan(plan, 1280, 720, frames=121)["release_cache"] is True
    with pytest.raises(BridgeError) as exc:
        media_plan(plan, 3840, 2160, frames=241)
    assert exc.value.code == "system_ram_oom"
    assert not media_plan({}, 1280, 720)["release_cache"]


@pytest.mark.parametrize("initial", [None,"ตอบภาษาไทย", [{"type":"text","text":"ตอบภาษาไทย"}]])
def test_mali_uses_one_qwen4_system_message_and_retains_history(initial):
    history = [{"role":"assistant","content":"Earlier reply"}, {"role":"user","content":"ชื่ออะไร"}]
    messages = ([{"role":"system","content":initial}] if initial else []) + history
    apply_mali_prompt(messages)
    assert messages[1:] == history
    assert messages[0]["role"] == "system"
    content = str(messages[0]["content"])
    if initial:
        assert "ตอบภาษาไทย" in content
    for expected in ("มะลิ","Qwen4","image-generation prompt","analyze an image"):
        assert expected in content
