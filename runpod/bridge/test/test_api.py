"""ทดสอบระดับ HTTP ด้วย FastAPI TestClient + ComfyUI จำลอง
ต้องติดตั้ง requirements-dev.txt (fastapi, httpx, python-multipart) — ถ้าไม่มีจะถูกข้าม
หมายเหตุ: ไฟล์นี้ยังไม่เคยถูกรันในสภาพแวดล้อมที่เขียน (ไม่มี fastapi) — รันด้วย `pytest runpod/bridge` บน Pod/เครื่องที่ติดตั้งแล้ว"""
import base64
import io
import sys
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    import fastapi  # noqa: F401
    import httpx  # noqa: F401
    try:
        import python_multipart  # noqa: F401  (python-multipart รุ่นใหม่)
    except ImportError:
        import multipart  # noqa: F401  (python-multipart รุ่นเก่า)
    from fastapi.testclient import TestClient
    HAVE = True
except ImportError:
    HAVE = False

from PIL import Image  # noqa: E402

from fake_comfy import FakeComfy  # noqa: E402
from models_config import parse_models  # noqa: E402
from settings import Settings  # noqa: E402

KEY = "test-key-" + "x" * 24
AUTH = {"Authorization": "Bearer " + KEY}
MODELS = {
    "models": [{"id": "test-sdxl", "checkpoint": "test-sdxl.safetensors"},
               {"id": "unsupported-family", "checkpoint": "test-sdxl.safetensors", "family": "flux"}],
    "video_models": [{
        "id": "wan-2.2-ti2v-5b", "display_name": "Test Wan", "diffusion_model": "wan2.2_ti2v_5B_fp16.safetensors",
        "text_encoder": "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "vae": "wan2.2_vae.safetensors",
        "fps": 24, "max_seconds": 5, "enabled": True,
    }],
}


def png(mode="RGB", size=(80, 60), color=(255, 0, 0)):
    b = io.BytesIO(); Image.new(mode, size, color).save(b, format="PNG"); return b.getvalue()


@unittest.skipUnless(HAVE, "ต้องติดตั้ง fastapi, httpx, python-multipart")
class ApiTests(unittest.TestCase):
    def setUp(self):
        import json, tempfile
        from main import create_app
        self.fake = FakeComfy().__enter__()
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = Path(self.tmp.name) / "models.json"; self.cfg.write_text(json.dumps(MODELS))
        self.settings = Settings(api_key=KEY, comfy_url=self.fake.url, models_config=self.cfg, poll_interval=0.02,
                                 max_upload_bytes=64 * 1024, request_timeout=5.0, comfy_timeout=5.0, job_dir=Path(self.tmp.name) / "jobs")
        self.app = create_app(self.settings)
        self.client = TestClient(self.app).__enter__()   # context manager = event loop เดียวตลอดการทดสอบ

    def tearDown(self):
        self.client.__exit__(None, None, None); self.fake.__exit__(); self.tmp.cleanup()

    def test_health_open_models_need_key(self):
        r = self.client.get("/health"); self.assertEqual((r.status_code, r.json()), (200, {"status": "ok", "comfyui": True}))
        self.assertEqual(self.client.get("/v1/models").status_code, 401)
        r = self.client.get("/v1/models", headers=AUTH)
        self.assertEqual([m["id"] for m in r.json()["data"]], ["test-sdxl", "wan-2.2-ti2v-5b"])   # flux ไม่ถูกแสดง
        retired = self.client.post("/v1/chat/completions", headers=AUTH, json={"model": "ai-code-chat-fiction"})
        self.assertEqual(retired.status_code, 404)

    def test_diagnostics_requires_bearer_and_returns_allow_listed_report(self):
        self.assertEqual(self.client.get("/v1/diagnostics").status_code, 401)
        r = self.client.get("/v1/diagnostics", headers=AUTH)
        self.assertEqual(r.status_code, 200, r.text)
        data = r.json()
        self.assertIn("python", data["versions"])
        self.assertEqual(len(data["comfy"]["requiredNodes"]), 11)
        self.assertEqual(data["models"][0]["id"], "test-sdxl")
        self.assertNotIn(KEY, r.text)
        self.assertNotIn(str(self.cfg), r.text)
        self.assertEqual(set(data["queue"]) >= {"totalSlots", "freeSlots", "waiting"}, True)

    def test_public_image_moderation_requires_auth_and_returns_only_a_verdict(self):
        class FakeClassifier:
            def __init__(self):
                self.scores = iter((0.0, 1.0))
                self.seen = []

            def classify(self, image_bytes):
                self.seen.append(image_bytes)
                return SimpleNamespace(nsfw=next(self.scores))

        detector = FakeClassifier()
        self.app.state.nsfw_classifier = detector
        image = png()
        body = {"image": base64.b64encode(image).decode()}
        self.assertEqual(self.client.post("/v1/moderation", json=body).status_code, 401)
        safe = self.client.post("/v1/moderation", headers=AUTH, json=body)
        self.assertEqual(safe.status_code, 200, safe.text)
        self.assertTrue(safe.json()["safe"])
        self.assertFalse(safe.json()["is_nsfw"])
        unsafe = self.client.post("/v1/moderation", headers=AUTH, json=body)
        self.assertEqual(unsafe.status_code, 200, unsafe.text)
        self.assertFalse(unsafe.json()["safe"])
        self.assertTrue(unsafe.json()["is_nsfw"])
        self.assertEqual(detector.seen, [image, image])
        self.assertEqual(self.client.post("/v1/moderation", headers=AUTH, json={"image": "not-base64"}).status_code, 400)

    def test_public_video_moderation_samples_frames_and_rejects_long_video(self):
        class FakeReader:
            def __init__(self, duration=2):
                self.frames = iter([{"size": (4, 4), "fps": 1, "duration": duration}, bytes([120] * 48), bytes([121] * 48)])

            def __iter__(self):
                return self

            def __next__(self):
                return next(self.frames)

            def close(self):
                pass

        class FakeClassifier:
            def __init__(self):
                self.seen = []

            def classify(self, image):
                self.seen.append(image.size)
                return SimpleNamespace(nsfw=0.0)

        detector = FakeClassifier()
        self.app.state.nsfw_classifier = detector
        ffmpeg = SimpleNamespace(read_frames=lambda *_args, **_kwargs: FakeReader())
        video = b"\x00\x00\x00\x18ftypisom" + bytes(16)
        body = {"media_type": "video/mp4", "video": base64.b64encode(video).decode()}
        with patch.dict(sys.modules, {"imageio_ffmpeg": ffmpeg}):
            safe = self.client.post("/v1/moderation", headers=AUTH, json=body)
        self.assertEqual(safe.status_code, 200, safe.text)
        self.assertTrue(safe.json()["safe"])
        self.assertEqual(safe.json()["frames_sampled"], 2)
        self.assertEqual(detector.seen, [(4, 4), (4, 4)])

        ffmpeg = SimpleNamespace(read_frames=lambda *_args, **_kwargs: FakeReader(duration=61))
        with patch.dict(sys.modules, {"imageio_ffmpeg": ffmpeg}):
            long = self.client.post("/v1/moderation", headers=AUTH, json=body)
        self.assertEqual(long.status_code, 413)

    def test_wrong_auth_everywhere_and_key_never_echoed(self):
        for hdr in ({}, {"Authorization": "Bearer nope"}, {"Authorization": "Basic " + KEY}):
            for method, url, kw in (("get", "/v1/models", {}), ("post", "/v1/images/generations", {"json": {"prompt": "x"}}),
                                    ("post", "/v1/images/edits", {"data": {"prompt": "x"}, "files": [("image", ("a.png", png(), "image/png"))]})):
                r = getattr(self.client, method)(url, headers=hdr, **kw)
                self.assertEqual(r.status_code, 401, (url, hdr)); self.assertNotIn(KEY, r.text)
        self.assertEqual(self.fake.prompts, {})

    def test_generations_success(self):
        r = self.client.post("/v1/images/generations", headers=AUTH, json={"model": "test-sdxl", "prompt": "cat", "n": 2, "size": "1216x832", "seed": 5, "steps": 10, "cfg_scale": 5})
        self.assertEqual(r.status_code, 200, r.text)
        data = r.json()["data"]; self.assertEqual(len(data), 2)
        self.assertEqual(base64.b64decode(data[0]["b64_json"])[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(len(self.fake.free_calls), 1)

    def test_generations_errors(self):
        post = lambda headers=AUTH, **kw: self.client.post("/v1/images/generations", headers=headers, **kw)
        self.assertEqual(post(json={"model": "nope", "prompt": "x"}).status_code, 400)
        self.assertEqual(post(json={"model": "unsupported-family", "prompt": "x"}).status_code, 400)
        self.assertEqual(post(json={"model": "test-sdxl"}).status_code, 400)
        self.assertEqual(post(json={"model": "test-sdxl", "prompt": "x", "n": 9}).status_code, 400)
        self.assertEqual(post(content=b"not json", headers={**AUTH, "Content-Type": "application/json"}).status_code, 400)
        self.assertEqual(post(content=b"[1,2]", headers={**AUTH, "Content-Type": "application/json"}).status_code, 400)
        self.assertEqual(post(content=b"x" * (300 * 1024), headers={**AUTH, "Content-Type": "application/json"}).status_code, 413)
        r = post(json={"model": "nope", "prompt": "x"})
        self.assertEqual(set(r.json()["error"]), {"message", "type", "code"})

    def test_unknown_route_is_json(self):
        r = self.client.get("/nope"); self.assertEqual(r.status_code, 404); self.assertIn("error", r.json())

    def test_edits_img2img_and_inpaint(self):
        base = {"model": "test-sdxl", "prompt": "make it blue", "size": "64x64", "strength": "0.5", "n": "1"}
        r = self.client.post("/v1/images/edits", headers=AUTH, data=base, files=[("image", ("a.png", png(), "image/png"))])
        self.assertEqual(r.status_code, 200, r.text); self.assertEqual(len(r.json()["data"]), 1)
        mask = Image.new("RGBA", (80, 60), (0, 0, 0, 255)); mask.paste((0, 0, 0, 0), (0, 0, 40, 60)); b = io.BytesIO(); mask.save(b, format="PNG")
        r = self.client.post("/v1/images/edits", headers=AUTH, data=base, files=[("image", ("a.png", png(), "image/png")), ("mask", ("m.png", b.getvalue(), "image/png"))])
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("11", list(self.fake.prompts.values())[-1])   # ใช้ workflow inpaint
        submitted = len(self.fake.prompts)
        r = self.client.post("/v1/images/edits", headers=AUTH, data=base, files=[("image[]", ("a.png", png(), "image/png")), ("image[]", ("b.png", png(), "image/png"))])
        self.assertEqual(r.status_code, 422, r.text)
        self.assertEqual(r.json()["error"]["code"], "unsupported_input_count")
        self.assertEqual(len(self.fake.prompts), submitted)

    def test_edits_errors(self):
        data = {"model": "test-sdxl", "prompt": "x", "size": "64x64"}
        big = png(size=(300, 300)) + b"0" * (70 * 1024)
        self.assertEqual(self.client.post("/v1/images/edits", headers=AUTH, data=data, files=[("image", ("a.png", big, "image/png"))]).status_code, 413)
        self.assertEqual(self.client.post("/v1/images/edits", headers=AUTH, data=data, files=[("image", ("a.png", b"GIF89a....", "image/gif"))]).status_code, 400)
        self.assertEqual(self.client.post("/v1/images/edits", headers=AUTH, data=data, files=[("other", ("a.png", png(), "image/png"))]).status_code, 400)
        self.assertEqual(self.client.post("/v1/images/edits", headers=AUTH, json=data).status_code, 415)
        five = [("image[]", (f"{i}.png", png(), "image/png")) for i in range(5)]
        self.assertEqual(self.client.post("/v1/images/edits", headers=AUTH, data=data, files=five).status_code, 400)

    def test_timeout_504(self):
        self.fake.mode = "hang"; object.__setattr__(self.settings, "comfy_timeout", 0.3)
        r = self.client.post("/v1/images/generations", headers=AUTH, json={"model": "test-sdxl", "prompt": "x"})
        self.assertEqual((r.status_code, r.json()["error"]["code"]), (504, "timeout"))

    def test_video_jobs_are_queued_polled_and_downloaded(self):
        def send_video(fields, headers=AUTH):
            boundary = "bridge-test-boundary"
            chunks = []
            for key, value in fields.items():
                chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{value}\r\n".encode())
            chunks.append(f"--{boundary}--\r\n".encode())
            return self.client.post("/v1/videos", headers={**headers, "Content-Type": f"multipart/form-data; boundary={boundary}"}, content=b"".join(chunks))
        self.assertEqual(send_video({"model": "wan-2.2-ti2v-5b", "prompt": "x"}, headers={}).status_code, 401)
        image_result = self.client.post("/v1/images/generations", headers=AUTH, json={
            "model": "test-sdxl", "prompt": "A test image", "size": "64x64",
        })
        self.assertEqual(image_result.status_code, 200, image_result.text)
        created = send_video({
            "model": "wan-2.2-ti2v-5b", "prompt": "A paper kite in a clear sky", "seconds": "5",
            "size": "1280x720", "seed": "42",
        })
        self.assertEqual(created.status_code, 202, created.text)
        job_id = created.json()["id"]
        self.assertEqual(created.json()["status"], "queued")
        status = {}
        for _ in range(40):
            response = self.client.get(f"/v1/videos/{job_id}", headers=AUTH)
            self.assertEqual(response.status_code, 200, response.text)
            status = response.json()
            if status["status"] in {"completed", "failed"}:
                break
            time.sleep(0.025)
        self.assertEqual(status["status"], "completed", status)
        self.assertEqual(self.client.get(f"/v1/videos/{job_id}/content").status_code, 401)
        content = self.client.get(f"/v1/videos/{job_id}/content", headers=AUTH)
        self.assertEqual(content.status_code, 200, content.text)
        self.assertTrue(content.headers["content-type"].startswith("video/mp4"))
        self.assertEqual(content.content[:8], b"\x00\x00\x00\x18ftyp")
        workflow = next(graph for graph in self.fake.prompts.values()
                        if any(node.get("class_type") == "SaveVideo" for node in graph.values()))
        self.assertEqual(workflow["7"]["inputs"]["length"], 121)
        self.assertEqual(workflow["7"]["inputs"]["width"], 1280)
        self.assertEqual(workflow["7"]["inputs"]["height"], 720)
        self.assertEqual(len(self.fake.free_calls), 2)  # same live bridge, model unloaded on image/video transition

    def test_video_job_rejects_unknown_model_or_oversized_duration(self):
        def post(**data):
            boundary = "bridge-test-boundary"
            chunks = [f"--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{value}\r\n".encode() for key, value in data.items()]
            chunks.append(f"--{boundary}--\r\n".encode())
            return self.client.post("/v1/videos", headers={**AUTH, "Content-Type": f"multipart/form-data; boundary={boundary}"}, content=b"".join(chunks))
        self.assertEqual(post(model="missing", prompt="x").status_code, 400)
        self.assertEqual(post(model="wan-2.2-ti2v-5b", prompt="x", seconds="6").status_code, 400)

    def test_queue_full_429(self):
        svc = self.app.state.service; object.__setattr__(svc.s, "queue_max", 0)
        held = svc._slots.get_nowait()   # จำลองว่ามีงานกำลังใช้ slot
        try:
            r = self.client.post("/v1/images/generations", headers=AUTH, json={"model": "test-sdxl", "prompt": "x"})
            self.assertEqual((r.status_code, r.headers.get("retry-after")), (429, "15"))
        finally:
            svc._slots.put_nowait(held)


if __name__ == "__main__":
    unittest.main()
