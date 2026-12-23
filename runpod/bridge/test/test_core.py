import io
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from PIL import Image, ImageOps  # noqa: E402

from auth import verify_bearer  # noqa: E402
from errors import BridgeError  # noqa: E402
from imaging import auto_size, composite_inpaint, load_upload, normalize_mask, parse_size, prepare_init_image, prepare_mask, sniff_format  # noqa: E402
from models_config import ConfigError, load_models, parse_models  # noqa: E402
from params import parse_request  # noqa: E402
from settings import Settings, SettingsError  # noqa: E402
from workflows import KIND_FILES, WORKFLOW_DIR, build_workflow, join_prompt  # noqa: E402

KEY = "k" * 32
S = Settings(api_key=KEY)
BRIDGE = Path(__file__).resolve().parents[1]


def img_bytes(mode="RGB", size=(64, 48), color=(200, 30, 30), fmt="PNG"):
    buf = io.BytesIO(); Image.new(mode, size, color).save(buf, format=fmt); return buf.getvalue()


class SettingsTests(unittest.TestCase):
    def test_key_required(self):
        with self.assertRaises(SettingsError): Settings(api_key="")
        with self.assertRaises(SettingsError): Settings(api_key="short")

    def test_comfy_must_be_loopback(self):
        for bad in ("http://0.0.0.0:8188", "http://10.0.0.5:8188", "https://127.0.0.1:8188", "http://evil.com:8188", "http://127.0.0.1:8188/x"):
            with self.assertRaises(SettingsError, msg=bad): Settings(api_key=KEY, comfy_url=bad)
        Settings(api_key=KEY, comfy_url="http://localhost:8188")

    def test_from_env(self):
        s = Settings.from_env({"IMAGE_API_KEY": KEY, "PORT": "9001"})
        self.assertEqual((s.port, s.concurrency, s.max_upload_bytes), (9001, 1, 12 * 1024 * 1024))
        with self.assertRaises(SettingsError):
            Settings.from_env({"IMAGE_API_KEY": KEY, "IMAGE_CONCURRENCY": "2"})
        with self.assertRaises(SettingsError): Settings.from_env({"IMAGE_API_KEY": KEY, "PORT": "abc"})
        with self.assertRaises(SettingsError): Settings.from_env({"IMAGE_API_KEY": KEY, "IMAGE_MAX_IMAGES": "9"})


class AuthTests(unittest.TestCase):
    def test_ok(self):
        verify_bearer("Bearer " + KEY, KEY); verify_bearer("bearer " + KEY, KEY)

    def test_rejects(self):
        for h in (None, "", "Bearer", "Bearer ", "Bearer wrong", "Basic " + KEY, KEY, "Bearer " + KEY + "x", "Bearer " + KEY[:-1]):
            with self.assertRaises(BridgeError, msg=h) as c: verify_bearer(h, KEY)
            self.assertEqual(c.exception.status, 401)
            self.assertNotIn(KEY, c.exception.message)


class ConfigTests(unittest.TestCase):
    def test_example_file_loads_fail_closed(self):
        default, models = load_models(BRIDGE / "config" / "models.example.json")
        self.assertEqual(default, "sdxl-placeholder-disabled")
        self.assertEqual(len(models), 1)
        self.assertFalse(models[default].enabled)
        self.assertEqual(models[default].family, "sdxl")

    def test_rejects_bad_checkpoint_paths(self):
        for bad in ("../x.safetensors", "/etc/passwd", "a\\b.safetensors", "C:x.safetensors", "a/../b.safetensors", "", None, 5):
            with self.assertRaises(ConfigError, msg=repr(bad)):
                parse_models({"models": [{"id": "m", "checkpoint": bad}]})
        parse_models({"models": [{"id": "m", "checkpoint": "sub/ok.safetensors"}]})

    def test_rejects_bad_ids_dupes_family(self):
        for m in ({"id": "../x", "checkpoint": "a"}, {"id": "", "checkpoint": "a"}, {"id": "a b", "checkpoint": "a"},
                  {"id": "m", "checkpoint": "a", "family": "sd3"}, {"id": "m", "checkpoint": "a", "defaults": {"sampler": "x; y"}}):
            with self.assertRaises(ConfigError, msg=str(m)): parse_models({"models": [m]})
        _, qwen = parse_models({"models": [{"id": "qwen", "checkpoint": "qwen.safetensors", "family": "qwen"}]})
        self.assertTrue(qwen["qwen"].supported)
        with self.assertRaises(ConfigError): parse_models({"models": [{"id": "m", "checkpoint": "a"}, {"id": "m", "checkpoint": "b"}]})
        with self.assertRaises(ConfigError): parse_models({"models": [{"id": "m", "checkpoint": "a"}], "default_model": "zzz"})

    def test_missing_file_message(self):
        with self.assertRaises(ConfigError) as c: load_models(BRIDGE / "nope.json")
        self.assertIn("models.example.json", str(c.exception))


class ParamsTests(unittest.TestCase):
    def test_valid(self):
        r = parse_request({"prompt": " a cat ", "model": "m", "n": "2", "size": "1024x1024", "steps": 30, "cfg_scale": "6.5", "seed": 0, "negative_prompt": "bad"}, S)
        self.assertEqual((r.prompt, r.n, r.steps, r.cfg_scale, r.seed, r.negative_prompt), ("a cat", 2, 30, 6.5, 0, "bad"))

    def test_invalid(self):
        bad = [{}, {"prompt": ""}, {"prompt": "x", "n": 5}, {"prompt": "x", "n": 0}, {"prompt": "x", "n": 1.5}, {"prompt": "x", "steps": 999},
               {"prompt": "x", "steps": True}, {"prompt": "x", "cfg_scale": 0}, {"prompt": "x", "cfg_scale": "nan"}, {"prompt": "x", "seed": -1},
               {"prompt": "x", "seed": 2 ** 32}, {"prompt": "x", "strength": 0.01}, {"prompt": "x", "strength": 1.5}, {"prompt": 5},
               {"prompt": "x" * 9000}, {"prompt": "x", "upscale": True}, {"prompt": "x", "face_detail": "1"}, {"prompt": "x\x00y"}]
        for b in bad:
            with self.assertRaises(BridgeError, msg=str(b)[:60]) as c: parse_request(b, S)
            self.assertEqual(c.exception.status, 400)

    def test_ignores_unknown_and_falsey_upscale(self):
        r = parse_request({"prompt": "x", "response_format": "b64_json", "quality": "hd", "upscale": "false"}, S)
        self.assertEqual(r.kind, "txt2img")


def image_bytes(img):
    buf = io.BytesIO(); img.save(buf, format="PNG"); return buf.getvalue()


class ImagingTests(unittest.TestCase):
    def test_sniff(self):
        self.assertEqual(sniff_format(img_bytes()), "png")
        self.assertEqual(sniff_format(img_bytes(fmt="JPEG")), "jpeg")
        self.assertEqual(sniff_format(img_bytes(fmt="WEBP")), "webp")
        self.assertIsNone(sniff_format(img_bytes(fmt="GIF")))
        self.assertIsNone(sniff_format(b"<svg></svg>"))

    def test_size(self):
        self.assertEqual(parse_size("1216x832", S), (1216, 832))
        self.assertEqual(parse_size(None, S), (1024, 1024))
        self.assertEqual(parse_size("auto", S), (1024, 1024))
        self.assertIsNone(parse_size("auto", S, default=None))
        for bad in ("1001x1000", "1020x1020", "abc", "1024", "32x32", "2048x2048", "1536x1536", "1024x1024x1", "-8x8"):
            with self.assertRaises(BridgeError, msg=bad): parse_size(bad, S)

    def test_auto_size(self):
        w, h = auto_size((4000, 3000), S)
        self.assertTrue(w % 8 == 0 and h % 8 == 0 and w * h <= S.max_pixels and max(w, h) <= S.max_side)
        w, h = auto_size((100, 100), S)
        self.assertGreaterEqual(min(w, h), S.min_side)

    def test_upload_checks(self):
        with self.assertRaises(BridgeError) as c: load_upload(b"", S)
        self.assertEqual(c.exception.code, "empty_file")
        with self.assertRaises(BridgeError) as c: load_upload(b"GIF89a....", S)
        self.assertEqual(c.exception.code, "unsupported_image")
        with self.assertRaises(BridgeError) as c: load_upload(b"\x89PNG\r\n\x1a\n" + b"garbage", S)
        self.assertEqual(c.exception.code, "invalid_image")
        small = Settings(api_key=KEY, max_upload_bytes=1024)
        with self.assertRaises(BridgeError) as c: load_upload(img_bytes(size=(300, 300)) + b"0" * 2000, small)
        self.assertEqual(c.exception.status, 413)
        previous_limit = Image.MAX_IMAGE_PIXELS
        tiny_px = Settings(api_key=KEY, max_input_pixels=1000)
        with self.assertRaises(BridgeError) as c: load_upload(img_bytes(size=(64, 64)), tiny_px)
        self.assertEqual(c.exception.code, "image_too_large")
        self.assertEqual(Image.MAX_IMAGE_PIXELS, previous_limit)

    def test_init_image_is_rgb_png_at_size(self):
        img = load_upload(img_bytes("RGBA", (80, 40), (255, 0, 0, 0)), S)
        out = Image.open(io.BytesIO(prepare_init_image(img, (64, 64))))
        self.assertEqual((out.mode, out.size), ("RGB", (64, 64)))
        self.assertEqual(out.getpixel((5, 5)), (255, 255, 255))   # โปร่งใส → พื้นขาว

    def test_landscape_and_portrait_are_contained_without_center_crop(self):
        # สีแดงที่มุมทั้งสี่ต้องยังอยู่ครบ; พื้นที่เติมขอบเป็นสีขาว
        for source_size, target_size, points in (
            ((120, 60), (64, 64), [(2, 18), (61, 18)]),
            ((60, 120), (64, 64), [(18, 2), (18, 61)]),
        ):
            src = Image.new("RGB", source_size, (220, 10, 10))
            out = Image.open(io.BytesIO(prepare_init_image(src, target_size))).convert("RGB")
            self.assertEqual(out.size, target_size)
            for point in points:
                self.assertGreater(out.getpixel(point)[0], 180, f"source content cropped at {point}")
            self.assertEqual(out.getpixel((0, 0)), (255, 255, 255))

    def test_mask_uses_same_contain_geometry_and_padding_is_keep(self):
        src_size = (120, 60)
        m = Image.new("RGBA", src_size, (0, 0, 0, 255))
        # ด้านซ้ายเป็นพื้นที่แก้ (โปร่งใส); ด้านขวาคงเดิม
        m.paste((0, 0, 0, 0), (0, 0, 60, 60))
        out = self._mask_png(m, blur=0, image_size=src_size, size=(64, 64))
        self.assertEqual(out.size, (64, 64))
        # ภาพ contain อยู่ช่วง y=16..47; mask ที่สอดคล้องกันต้องอยู่ช่วงเดียวกัน
        self.assertEqual(out.getpixel((10, 20)), 255)
        self.assertEqual(out.getpixel((50, 20)), 0)
        self.assertEqual(out.getpixel((10, 5)), 0)

    def test_composite_changes_only_mask_and_preserves_original_pixels(self):
        original = Image.new("RGB", (32, 16), (210, 20, 30))
        generated = Image.new("RGB", (32, 16), (10, 120, 200))
        mask = Image.new("L", (32, 16), 0)
        mask.paste(255, (0, 0, 12, 16))
        result = Image.open(io.BytesIO(composite_inpaint(
            image_bytes(generated), original, mask
        ))).convert("RGB")
        self.assertEqual(result.size, original.size)
        self.assertEqual(result.getpixel((4, 8)), (10, 120, 200))
        self.assertEqual(result.getpixel((24, 8)), (210, 20, 30))

    def test_composite_reverses_contain_padding_before_mapping_to_original(self):
        original = Image.new('RGB', (60, 40), (210, 20, 30))
        fitted = ImageOps.contain(original, (64, 64), method=Image.Resampling.LANCZOS)
        generated = Image.new('RGB', (64, 64), (250, 0, 250))
        left, top = (64 - fitted.width) // 2, (64 - fitted.height) // 2
        generated.paste(Image.new('RGB', fitted.size, (10, 120, 200)), (left, top))
        mask = Image.new('L', original.size, 255)
        result = Image.open(io.BytesIO(composite_inpaint(
            image_bytes(generated), original, mask
        ))).convert('RGB')
        self.assertEqual(result.size, original.size)
        self.assertEqual(result.getpixel((30, 20)), (10, 120, 200))
        self.assertNotEqual(result.getpixel((30, 20)), (250, 0, 250))  # ไม่ดึง padding กลับมาทับภาพ

    def _mask_png(self, mask_img, blur=0, image_size=(64, 64), size=(64, 64)):
        return Image.open(io.BytesIO(prepare_mask(mask_img, image_size, size, blur))).convert("L")

    def test_mask_transparent_means_edit(self):
        m = Image.new("RGBA", (64, 64), (0, 0, 0, 255)); m.paste((0, 0, 0, 0), (0, 0, 32, 64))   # ซ้ายโปร่งใส
        out = self._mask_png(m)
        self.assertEqual((out.getpixel((10, 10)), out.getpixel((50, 10))), (255, 0))

    def test_rgba_mask_combines_transparent_and_opaque_white_edit_regions(self):
        mask = Image.new('RGBA', (64, 64), (0, 0, 0, 255))
        mask.paste((0, 0, 0, 0), (0, 0, 20, 64))
        mask.paste((255, 255, 255, 255), (40, 0, 64, 64))
        out = self._mask_png(mask)
        self.assertEqual((out.getpixel((10, 10)), out.getpixel((30, 10)), out.getpixel((50, 10))), (255, 0, 255))

    def test_mask_white_means_edit_when_opaque(self):
        m = Image.new("RGB", (64, 64), (0, 0, 0)); m.paste((255, 255, 255), (32, 0, 64, 64))
        out = self._mask_png(m)
        self.assertEqual((out.getpixel((10, 10)), out.getpixel((50, 10))), (0, 255))

    def test_mask_with_different_aspect_ratio_is_rejected_instead_of_stretched(self):
        mask = Image.new('L', (100, 40), 255)
        with self.assertRaises(BridgeError) as c:
            prepare_mask(mask, (100, 60), (64, 64), 0)
        self.assertEqual(c.exception.code, 'mask_aspect_mismatch')

    def test_mask_resized_and_blurred_and_empty_rejected(self):
        m = Image.new("L", (128, 128), 0); m.paste(255, (0, 0, 64, 128))
        out = Image.open(io.BytesIO(prepare_mask(m, (128, 128), (64, 64), 3))).convert("L")
        self.assertEqual(out.size, (64, 64)); self.assertTrue(0 < out.getpixel((32, 10)) < 255)
        for empty in (Image.new("L", (64, 64), 0), Image.new("RGBA", (64, 64), (0, 0, 0, 255))):
            with self.assertRaises(BridgeError) as c: prepare_mask(empty, (64, 64), (64, 64), 0)
            self.assertEqual(c.exception.code, "empty_mask")


class WorkflowTests(unittest.TestCase):
    QWEN_SCHEMAS = {
        "TextEncodeQwenImageEditPlus": {
            "input": {
                "required": {"clip": ["CLIP"], "prompt": ["STRING"]},
                "optional": {"vae": ["VAE"], "image1": ["IMAGE"], "target_size": ["INT", {"default": 896}]},
            },
            "output": ["CONDITIONING"],
        },
        "EmptySD3LatentImage": {"input": {"required": {"width": ["INT"], "height": ["INT"], "batch_size": ["INT"]}}},
        "ConditioningZeroOut": {"input": {"required": {"conditioning": ["CONDITIONING"]}}},
    }

    def setUp(self):
        # Workflow tests use synthetic SDXL metadata; they must not depend on
        # real checkpoint sources or enabled production models in the example config.
        _, self.models = parse_models({
            "models": [{
                "id": "test-sdxl",
                "display_name": "Synthetic SDXL test model",
                "family": "sdxl",
                "checkpoint": "test-only-checkpoint.safetensors",
                "enabled": True,
            }]
        })
        _, qwen_models = parse_models({"models": [{
            "id": "qwen-rapid-aio-nsfw-v23",
            "checkpoint": "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors",
            "family": "qwen",
            "defaults": {"steps": 4, "cfg_scale": 1, "sampler": "euler_ancestral", "scheduler": "beta"},
        }]})
        self.qwen = qwen_models["qwen-rapid-aio-nsfw-v23"]

    def test_templates_are_well_formed(self):
        for kind, fn in KIND_FILES.items():
            wf = json.loads((WORKFLOW_DIR / fn).read_text())
            for nid, node in wf.items():
                self.assertIn("class_type", node)
                for v in node["inputs"].values():
                    if isinstance(v, list):
                        self.assertIn(v[0], wf, f"{fn}: node {nid} links to missing node {v[0]}")
            self.assertEqual(wf["8"]["class_type"], "PreviewImage")
            self.assertEqual(wf["6"]["class_type"], "KSampler")

    def _build(self, kind, model="test-sdxl", **kw):
        base = dict(prompt="a cat", negative="blurry", seed=7, steps=20, cfg=6.0, size=(1216, 832))
        base.update(kw)
        return build_workflow(kind, self.models[model], **base)

    def test_txt2img(self):
        wf = self._build("txt2img")
        self.assertEqual(wf["5"]["inputs"], {"width": 1216, "height": 832, "batch_size": 1})
        self.assertEqual(wf["3"]["inputs"]["text"], "a cat")
        self.assertEqual(wf["4"]["inputs"]["text"], "blurry")
        self.assertEqual(wf["2"]["inputs"]["stop_at_clip_layer"], -1)
        self.assertEqual((wf["6"]["inputs"]["seed"], wf["6"]["inputs"]["denoise"]), (7, 1.0))
        self.assertEqual(wf["1"]["inputs"]["ckpt_name"], self.models["test-sdxl"].checkpoint)

    def test_sdxl_has_no_extra_prompt_tags(self):
        wf = self._build("txt2img", negative="")
        self.assertEqual(wf["3"]["inputs"]["text"], "a cat"); self.assertEqual(wf["4"]["inputs"]["text"], "")
        self.assertEqual(wf["2"]["inputs"]["stop_at_clip_layer"], -1)

    def test_img2img_and_inpaint(self):
        wf = self._build("img2img", strength=0.55, image_name="i.png")
        self.assertEqual((wf["5"]["inputs"]["image"], wf["6"]["inputs"]["denoise"]), ("i.png", 0.55))
        self.assertEqual(wf["6"]["inputs"]["latent_image"], ["9", 0])
        wf = self._build("inpaint", image_name="i.png", mask_name="m.png")
        self.assertEqual(wf["10"]["inputs"]["image"], "m.png"); self.assertEqual(wf["6"]["inputs"]["denoise"], 0.7)
        self.assertEqual(wf["6"]["inputs"]["latent_image"], ["11", 0])
        with self.assertRaises(ValueError): self._build("inpaint", image_name="i.png")

    def test_flux_refused(self):
        _, m = parse_models({"models": [{"id": "flux1", "family": "flux", "checkpoint": "f.safetensors"}]})
        with self.assertRaises(BridgeError) as c:
            build_workflow("txt2img", m["flux1"], prompt="x", negative="", seed=1, steps=4, cfg=1, size=(512, 512))
        self.assertEqual(c.exception.status, 400)

    def test_qwen_uses_separate_workflow_and_model_defaults(self):
        wf = build_workflow(
            "txt2img", self.qwen, prompt="เปลี่ยนสีเสื้อเป็นสีแดง", negative="ignored by model profile",
            seed=5, steps=4, cfg=1, size=(1536, 864), node_schemas=self.QWEN_SCHEMAS,
        )
        self.assertEqual(wf["1"]["class_type"], "CheckpointLoaderSimple")
        self.assertEqual(wf["1"]["inputs"]["ckpt_name"], self.qwen.checkpoint)
        self.assertEqual(wf["2"]["class_type"], "EmptySD3LatentImage")
        self.assertEqual((wf["2"]["inputs"]["width"], wf["2"]["inputs"]["height"]), (1536, 864))
        self.assertEqual(wf["3"]["class_type"], "TextEncodeQwenImageEditPlus")
        self.assertEqual(wf["3"]["inputs"]["prompt"], "เปลี่ยนสีเสื้อเป็นสีแดง")
        self.assertEqual(wf["3"]["inputs"]["target_size"], 896)
        self.assertEqual(wf["4"]["class_type"], "ConditioningZeroOut")
        sampler = wf["5"]["inputs"]
        self.assertEqual((sampler["steps"], sampler["cfg"], sampler["sampler_name"], sampler["scheduler"]),
                         (4, 1.0, "euler_ancestral", "beta"))
        self.assertEqual(sampler["denoise"], 1.0)
        self.assertEqual(wf["7"]["class_type"], "PreviewImage")
        self.assertNotIn("CLIPTextEncode", {node["class_type"] for node in wf.values()})

    def test_qwen_edit_connects_full_reference_image_not_sdxl_mask_workflow(self):
        for kind in ("img2img", "inpaint"):
            wf = build_workflow(
                kind, self.qwen, prompt="เปลี่ยนสีเสื้อเป็นสีแดง", negative="", seed=2,
                steps=4, cfg=1, size=(1024, 1024), image_name="bridge_init_0.png",
                mask_name="bridge_mask_0.png", node_schemas=self.QWEN_SCHEMAS,
            )
            self.assertEqual(wf["3"]["inputs"]["image1"], ["8", 0])
            self.assertEqual(wf["8"]["class_type"], "LoadImage")
            self.assertEqual(wf["8"]["inputs"]["image"], "bridge_init_0.png")
            self.assertNotIn("LoadImageMask", {node["class_type"] for node in wf.values()})

    def test_qwen_requires_live_comfy_node_schema(self):
        with self.assertRaises(BridgeError) as c:
            build_workflow("txt2img", self.qwen, prompt="x", negative="", seed=1, steps=4, cfg=1,
                           size=(1024, 1024))
        self.assertEqual((c.exception.status, c.exception.code), (503, "qwen_nodes_unavailable"))

        no_image = dict(self.QWEN_SCHEMAS)
        no_image["TextEncodeQwenImageEditPlus"] = {
            "input": {"required": {"clip": ["CLIP"], "prompt": ["STRING"]}},
            "output": ["CONDITIONING"],
        }
        with self.assertRaises(BridgeError) as c:
            build_workflow("img2img", self.qwen, prompt="x", negative="", seed=1, steps=4, cfg=1,
                           size=(1024, 1024), image_name="in.png", node_schemas=no_image)
        self.assertEqual(c.exception.code, "qwen_nodes_unavailable")

    def test_qwen_rejects_schema_with_wrong_input_types(self):
        wrong_type = dict(self.QWEN_SCHEMAS)
        wrong_type["TextEncodeQwenImageEditPlus"] = {
            "input": {"required": {"clip": ["STRING"], "prompt": ["STRING"]}},
            "output": ["CONDITIONING"],
        }
        with self.assertRaises(BridgeError) as c:
            build_workflow("txt2img", self.qwen, prompt="x", negative="", seed=1, steps=4, cfg=1,
                           size=(1024, 1024), node_schemas=wrong_type)
        self.assertEqual((c.exception.status, c.exception.code), (503, "qwen_nodes_unavailable"))

    def test_prompt_is_data_not_structure(self):
        wf = self._build("txt2img", prompt='"}, "evil": {"x": 1}')
        self.assertEqual(set(wf), {"1", "2", "3", "4", "5", "6", "7", "8"})

    def test_join_prompt(self):
        self.assertEqual(join_prompt("a,", "", " b ", "c"), "a, b, c")


if __name__ == "__main__":
    unittest.main()


def test_collect_videos_reads_savevideo_images_key():
    from comfy_client import _collect_videos
    real = {"11": {"images": [{"filename": "video_ab.mp4", "subfolder": "bridge", "type": "output"}], "animated": [True]}}
    legacy = {"11": {"videos": [{"filename": "v.mp4", "subfolder": "", "type": "temp"}]}}
    image_only = {"8": {"images": [{"filename": "a.png", "subfolder": "", "type": "temp"}]}}
    assert [r.filename for r in _collect_videos(real)] == ["video_ab.mp4"]
    assert [r.filename for r in _collect_videos(legacy)] == ["v.mp4"]
    assert _collect_videos(image_only) == []
