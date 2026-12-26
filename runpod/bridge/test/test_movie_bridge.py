"""Exercise each Movie Studio profile against a local Comfy HTTP fixture."""
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from fake_comfy import FakeComfy, png_bytes
from main import create_app
from movie_workflows import TIWA, EDIT, WEHA, LOW, ENCODER, VAE
from models_config import load_models
from video_models import load_video_models
from settings import Settings
from comfy_client import ComfyClient

CONFIG = Path(__file__).resolve().parents[1]/"config"
AUTH = {"Authorization": "Bearer " + "k"*48, "X-Bridge-Owner": "test-owner"}


@pytest.mark.parametrize("mode", ["movie-image", "movie-video"])
def test_paired_catalog_and_workflow(tmp_path, monkeypatch, mode):
    monkeypatch.setenv("AICC_PROFILE", mode)
    monkeypatch.setenv("VIDEO_JOB_DIR", str(tmp_path/"video"))
    cfg = CONFIG/f"models.{mode}.json"
    with FakeComfy(checkpoints=()) as fake:
        s = Settings(api_key="k"*48, models_config=cfg, comfy_url=fake.url, job_dir=tmp_path/"images",
                     job_disk_reserve_bytes=0, poll_interval=.01)
        client = ComfyClient(fake.url, poll_interval=.01)
        if mode == "movie-video":
            spec = load_video_models(cfg)[WEHA]
            fake.video_files = {"unet": [spec.diffusion_model, LOW], "clip": [spec.text_encoder], "vae": [spec.vae]}
        else:
            _, models = load_models(cfg)
            fake.video_files = {"unet": [m.checkpoint for m in models.values()], "clip": [ENCODER], "vae": [VAE]}
        original = client.object_info

        async def info(name):
            fields = {"WanImageToVideo": "", "KSamplerAdvanced": "", "VAEDecodeTiled": "",
                      "ModelSamplingAuraFlow": "model shift", "CLIPTextEncode": "clip text"}
            if name in fields:
                return {name: {"input": {"required": {k: [] for k in fields[name].split()}}}}
            data = await original(name)
            if name == "CLIPLoader":
                data[name]["input"].update(optional={"type": [["qwen_image", "wan"]], "device": []})
            if name == "UNETLoader":
                data[name]["input"].update(optional={"weight_dtype": []})
            if name == "TextEncodeQwenImageEditPlus":
                data[name]["input"]["optional"]["image3"] = ["IMAGE"]
            return data
        client.object_info = info
        with TestClient(create_app(s, comfy=client), headers=AUTH) as http:
            ids = {m["id"] for m in http.get("/v1/models").json()["data"]}
            if mode == "movie-image":
                assert ids == {TIWA, EDIT}
                files = [("image[]", (str(i)+".png", png_bytes(), "image/png")) for i in range(3)]
                r = http.post("/v1/images/edits", files=files, data={"model": EDIT, "size": "64x64", "prompt": "a gate"})
                assert r.status_code == 200, r.text
                assert len(fake.uploads) == 3
                graph = next(iter(fake.prompts.values()))
                assert graph["7"]["inputs"]["image3"] == ["12", 0]
                return
            assert ids == {WEHA}
            fields = {"prompt": "clouds", "model": WEHA, "seconds": "6", "size": "1280x720"}
            r = http.post("/v1/videos", data=fields, files={"input_reference": ("start.png", png_bytes(), "image/png")})
            assert r.status_code == 202, r.text
            path = "/v1/videos/"+r.json()["id"]
            for _ in range(100):
                job = http.get(path).json()
                if job["status"] in ("failed", "completed"):
                    break
                time.sleep(.05)
            assert job["status"] == "completed", job
            assert http.get(path+"/content").content == fake.video_bytes
            assert next(iter(fake.prompts.values()))["11"]["inputs"]["unet_name"] == LOW
