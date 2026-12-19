import asyncio
import io
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from PIL import Image  # noqa: E402

from comfy_client import ComfyClient  # noqa: E402
from errors import BridgeError  # noqa: E402
from fake_comfy import FakeComfy, png_bytes  # noqa: E402
from models_config import parse_models  # noqa: E402
from params import ImageRequest  # noqa: E402
from service import ImageService  # noqa: E402
from settings import Settings  # noqa: E402

KEY = "k" * 32
MODELS = {"models": [
    {"id": "test-sdxl", "checkpoint": "test-sdxl.safetensors", "family": "sdxl"},
    {"id": "tagged-fixture", "checkpoint": "tagged-fixture.safetensors", "family": "sdxl", "clip_skip": 2, "prompt_prefix": "fixture-prefix"},
    {"id": "qwen-rapid-aio-nsfw-v23", "checkpoint": "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors", "family": "qwen",
     "defaults": {"steps": 4, "cfg_scale": 1, "sampler": "euler_ancestral", "scheduler": "beta"}},
    {"id": "missing-file", "checkpoint": "not-installed.safetensors"},
    {"id": "unsupported-family", "checkpoint": "test-sdxl.safetensors", "family": "flux"},
    {"id": "off", "checkpoint": "test-sdxl.safetensors", "enabled": False},
]}


def make(fake, **kw):
    s = Settings(api_key=KEY, comfy_url=fake.url, poll_interval=0.02, **kw)
    default, models = parse_models(MODELS)
    return ImageService(s, ComfyClient(fake.url, call_timeout=5, poll_interval=0.02), default, models)


def run(coro):
    return asyncio.run(coro)


def png(mode="RGB", size=(80, 60), color=(255, 0, 0)):
    buf = io.BytesIO(); Image.new(mode, size, color).save(buf, format="PNG"); return buf.getvalue()


class ServiceTests(unittest.TestCase):
    def test_list_models_only_installed_supported_enabled(self):
        for combo in (False, True):
            with FakeComfy(combo_format=combo) as f:
                ids = [m["id"] for m in run(make(f).list_models())]
            self.assertEqual(ids, ["test-sdxl", "tagged-fixture"])

    def test_txt2img_success(self):
        with FakeComfy() as f:
            out = run(make(f).generate(ImageRequest(prompt="cat", model="tagged-fixture", n=2, size="1216x832", seed=10, steps=12, cfg_scale=5.5, negative_prompt="bad")))
            self.assertEqual(len(out), 2)
            self.assertTrue(all(b[:8] == b"\x89PNG\r\n\x1a\n" for b in out))
            wfs = list(f.prompts.values())
        self.assertEqual([w["6"]["inputs"]["seed"] for w in wfs], [10, 11])
        w = wfs[0]
        self.assertEqual((w["5"]["inputs"]["width"], w["5"]["inputs"]["height"]), (1216, 832))
        self.assertEqual((w["6"]["inputs"]["steps"], w["6"]["inputs"]["cfg"]), (12, 5.5))
        self.assertEqual(w["3"]["inputs"]["text"], "fixture-prefix, cat"); self.assertEqual(w["4"]["inputs"]["text"], "bad")
        self.assertEqual(w["2"]["inputs"]["stop_at_clip_layer"], -2)

    def test_default_model_when_omitted_and_config_defaults(self):
        with FakeComfy() as f:
            run(make(f).generate(ImageRequest(prompt="x")))
            w = list(f.prompts.values())[0]
        self.assertEqual(w["1"]["inputs"]["ckpt_name"], "test-sdxl.safetensors")
        self.assertEqual((w["6"]["inputs"]["steps"], w["6"]["inputs"]["cfg"]), (30, 6.0))

    def test_img2img_uploads_normalized_png_and_strength(self):
        with FakeComfy() as f:
            run(make(f).generate(ImageRequest(prompt="x", model="test-sdxl", size="1024x1024", images=[png("RGBA", (80, 60), (1, 2, 3, 0))], strength=0.4)))
            w = list(f.prompts.values())[0]
            up = Image.open(io.BytesIO(f.uploads["bridge_init_0.png"]))
        self.assertEqual((up.mode, up.size), ("RGB", (1024, 1024)))
        self.assertEqual((w["5"]["inputs"]["image"], w["6"]["inputs"]["denoise"]), ("bridge_init_0.png", 0.4))
        self.assertEqual(w["8"]["class_type"], "SaveImage"); self.assertNotIn("11", w)

    def test_inpaint_uploads_mask_and_composites_only_selected_pixels(self):
        mask = Image.new("RGBA", (80, 60), (0, 0, 0, 255)); mask.paste((0, 0, 0, 0), (0, 0, 40, 60))
        buf = io.BytesIO(); mask.save(buf, format="PNG")
        original = png("RGB", (80, 60), (210, 20, 30))
        with FakeComfy() as f:
            result = run(make(f).generate(ImageRequest(prompt="x", model="test-sdxl", size="64x64", images=[original], mask=buf.getvalue())))
            w = list(f.prompts.values())[0]
            m = Image.open(io.BytesIO(f.uploads["bridge_mask_0.png"])).convert("L")
            final = Image.open(io.BytesIO(result[0])).convert("RGB")
        self.assertEqual(w["10"]["inputs"]["image"], "bridge_mask_0.png"); self.assertEqual(w["6"]["inputs"]["latent_image"], ["11", 0])
        self.assertGreater(m.getpixel((5, 30)), 200); self.assertLess(m.getpixel((60, 30)), 50)
        self.assertEqual(final.size, (80, 60))
        self.assertEqual(final.getpixel((10, 30)), (10, 120, 200))
        self.assertEqual(final.getpixel((70, 30)), (210, 20, 30))

    def test_edits_without_size_uses_image_aspect(self):
        with FakeComfy() as f:
            run(make(f).generate(ImageRequest(prompt="x", model="test-sdxl", images=[png(size=(400, 200))])))
            w = list(f.prompts.values())[0]
        self.assertEqual(w["5"]["inputs"]["image"], "bridge_init_0.png")
        up = Image.open(io.BytesIO(f.uploads["bridge_init_0.png"]))
        self.assertAlmostEqual(up.size[0] / up.size[1], 2.0, delta=0.05)

    def test_qwen_generates_and_edits_with_runtime_schema_and_qwen_defaults(self):
        qwen_checkpoint = "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors"
        with FakeComfy(checkpoints=("test-sdxl.safetensors", qwen_checkpoint)) as f:
            svc = make(f)
            run(svc.generate(ImageRequest(prompt="เปลี่ยนสีเสื้อเป็นสีแดง", model="qwen-rapid-aio-nsfw-v23",
                                          size="1024x1024", seed=8)))
            generation = list(f.prompts.values())[-1]
            self.assertEqual(generation["3"]["inputs"]["prompt"], "เปลี่ยนสีเสื้อเป็นสีแดง")
            self.assertEqual((generation["5"]["inputs"]["steps"], generation["5"]["inputs"]["cfg"],
                              generation["5"]["inputs"]["sampler_name"], generation["5"]["inputs"]["scheduler"]),
                             (4, 1.0, "euler_ancestral", "beta"))
            self.assertEqual(generation["2"]["inputs"]["width"], 1024)
            self.assertNotIn("image1", generation["3"]["inputs"])
            self.assertNotIn("CLIPTextEncode", {node["class_type"] for node in generation.values()})

            mask = Image.new("RGBA", (80, 60), (0, 0, 0, 255))
            mask.paste((0, 0, 0, 0), (0, 0, 40, 60))
            mask_bytes = io.BytesIO(); mask.save(mask_bytes, format="PNG")
            original = png("RGB", (80, 60), (210, 20, 30))
            result = run(svc.generate(ImageRequest(
                prompt="เปลี่ยนสีเสื้อเป็นสีแดง", model="qwen-rapid-aio-nsfw-v23",
                size="64x64", images=[original], mask=mask_bytes.getvalue(),
            )))
            edit = list(f.prompts.values())[-1]
            out = Image.open(io.BytesIO(result[0])).convert("RGB")
            self.assertEqual(edit["3"]["inputs"]["image1"], ["8", 0])
            self.assertEqual(edit["8"]["inputs"]["image"], "bridge_init_0.png")
            self.assertEqual((out.getpixel((10, 30)), out.getpixel((70, 30))), ((10, 120, 200), (210, 20, 30)))

    def test_qwen_missing_live_node_fails_without_fallback(self):
        qwen_checkpoint = "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors"
        with FakeComfy(checkpoints=(qwen_checkpoint,)) as f:
            svc = make(f)
            assert run(svc.list_models())[0]["kind"] == "image"
            for missing in ["LoadImage", "KSampler", "VAEDecode", "SaveImage", "TextEncodeQwenImageEditPlus"]:
                f.unavailable_nodes = {missing}
                assert run(svc.list_models()) == []
            svc = make(f)
            with self.assertRaises(BridgeError) as c:
                run(svc.generate(ImageRequest(prompt="x", model="qwen-rapid-aio-nsfw-v23")))
            self.assertEqual((c.exception.status, c.exception.code), (503, "qwen_nodes_unavailable"))
            self.assertEqual(f.prompts, {})

    def test_model_errors(self):
        with FakeComfy() as f:
            svc = make(f)
            for model, status, code in (("nope", 400, "model_not_found"), ("../../etc/passwd", 400, "model_not_found"),
                                        ("test-sdxl.safetensors", 400, "model_not_found"), ("off", 400, "model_not_found"),
                                        ("unsupported-family", 400, "model_family_not_supported"), ("missing-file", 503, "model_unavailable")):
                with self.assertRaises(BridgeError, msg=model) as c: run(svc.generate(ImageRequest(prompt="x", model=model)))
                self.assertEqual((c.exception.status, c.exception.code), (status, code), model)
            self.assertEqual(f.prompts, {})   # ไม่มีงานหลุดไปถึง ComfyUI

    def test_bad_inputs_rejected_before_comfy(self):
        with FakeComfy() as f:
            svc = make(f)
            for req in (ImageRequest(prompt="x", size="999x999"), ImageRequest(prompt="x", images=[b"GIF89a"]),
                        ImageRequest(prompt="x", images=[png()], mask=png("L", (80, 60), 0))):
                with self.assertRaises(BridgeError): run(svc.generate(req))
            self.assertEqual((f.prompts, f.uploads), ({}, {}))

    def test_comfy_rejects_workflow_hides_details(self):
        with FakeComfy() as f:
            f.mode = "reject"
            with self.assertRaises(BridgeError) as c: run(make(f).generate(ImageRequest(prompt="x")))
        self.assertEqual((c.exception.status, c.exception.code), (502, "comfyui_rejected"))
        self.assertNotIn("/secret", c.exception.message)

    def test_comfy_job_error(self):
        with FakeComfy() as f:
            f.mode = "error"
            with self.assertRaises(BridgeError) as c: run(make(f).generate(ImageRequest(prompt="x")))
        self.assertEqual(c.exception.code, "generation_failed")

    def test_comfy_down(self):
        f = FakeComfy(); url = f.url   # ไม่ได้สตาร์ท → ต่อไม่ได้
        s = Settings(api_key=KEY, comfy_url=url)
        default, models = parse_models(MODELS)
        svc = ImageService(s, ComfyClient(url, call_timeout=1), default, models)
        with self.assertRaises(BridgeError) as c: run(svc.generate(ImageRequest(prompt="x")))
        self.assertEqual((c.exception.status, c.exception.code), (502, "comfyui_unavailable"))
        f.server.server_close()

    def test_timeout_cancels_job_and_frees_slot(self):
        with FakeComfy() as f:
            f.mode = "hang"
            svc = make(f, comfy_timeout=5.0, request_timeout=5.0)
            object.__setattr__(svc.s, "comfy_timeout", 0.3)   # ลดเวลารอสำหรับเทสต์ (dataclass frozen)
            t = time.monotonic()
            with self.assertRaises(BridgeError) as c: run(svc.generate(ImageRequest(prompt="x")))
            self.assertLess(time.monotonic() - t, 3)
            self.assertEqual((c.exception.status, c.exception.code), (504, "timeout"))
            self.assertEqual(len(f.interrupted) + len(f.cancelled), 1)   # สั่งยกเลิกงานค้าง
            f.mode = "ok"
            self.assertEqual(len(run(svc.generate(ImageRequest(prompt="x")))), 1)   # slot ถูกคืนแล้ว

    def test_request_deadline_covers_queue_wait(self):
        with FakeComfy() as f:
            f.delay = 1.0
            svc = make(f)
            object.__setattr__(svc.s, "request_timeout", 0.5)
            object.__setattr__(svc.s, "queue_max", 5)

            async def two():
                return await asyncio.gather(svc.generate(ImageRequest(prompt="a")), svc.generate(ImageRequest(prompt="b")), return_exceptions=True)
            res = run(two())
        errs = [r for r in res if isinstance(r, BridgeError)]
        self.assertTrue(errs and all(e.code == "timeout" for e in errs))

    def test_queue_full_429_and_serial_execution(self):
        with FakeComfy() as f:
            f.delay = 0.4
            svc = make(f, queue_max=1)

            async def burst():
                tasks = [asyncio.create_task(svc.generate(ImageRequest(prompt=str(i)))) for i in range(3)]
                return await asyncio.gather(*tasks, return_exceptions=True)
            res = run(burst())
            ok = [r for r in res if isinstance(r, list)]; full = [r for r in res if isinstance(r, BridgeError)]
        self.assertEqual(len(ok), 2)                         # 1 กำลังทำ + 1 รอคิว
        self.assertEqual([(e.status, e.code) for e in full], [(429, "queue_full")])
        self.assertEqual(full[0].headers.get("Retry-After"), "15")
        self.assertEqual(svc.waiting, 0)

    def test_concurrency_one_means_never_two_running(self):
        with FakeComfy() as f:
            f.delay = 0.15
            svc = make(f, queue_max=5)
            peak = 0; active = 0
            orig = svc.comfy.queue_prompt

            async def spy(*a, **k):
                nonlocal peak, active
                active += 1; peak = max(peak, active)
                try: return await orig(*a, **k)
                finally: pass
            svc.comfy.queue_prompt = spy
            orig_fetch = svc.comfy.fetch_image

            async def fetch(*a, **k):
                nonlocal active
                r = await orig_fetch(*a, **k); active -= 1; return r
            svc.comfy.fetch_image = fetch

            async def go():
                return await asyncio.gather(*[svc.generate(ImageRequest(prompt=str(i))) for i in range(3)])
            run(go())
        self.assertEqual(peak, 1)

    def test_client_cancel_releases_slot_and_cancels_job(self):
        with FakeComfy() as f:
            f.mode = "hang"
            svc = make(f)

            async def go():
                t = asyncio.create_task(svc.generate(ImageRequest(prompt="x")))
                await asyncio.sleep(0.3); t.cancel()
                try: await t
                except asyncio.CancelledError: pass
                f.mode = "ok"
                return await svc.generate(ImageRequest(prompt="y"))
            self.assertEqual(len(run(go())), 1)
            self.assertEqual(len(f.interrupted) + len(f.cancelled), 1)


if __name__ == "__main__":
    unittest.main()
