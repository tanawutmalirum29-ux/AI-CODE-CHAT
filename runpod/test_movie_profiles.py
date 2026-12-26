"""Exercise the two separate Pod installations without downloading any weights."""
import os
from pathlib import Path
import subprocess
import sys
import pytest

ROOT = Path(__file__).resolve().parent
sys.path[:0] = [str(ROOT), str(ROOT / "bridge")]
import storage
import remove_model
from movie_workflows import TIWA, EDIT, WEHA, LOW, ENCODER, VAE, video_graph
from models_config import load_models
from video_models import load_video_models
from workflows import build_workflow
from errors import BridgeError
from gpu_control import handoff_target

IMAGE = ROOT / "bridge/config/models.movie-image.json"
VIDEO = ROOT / "bridge/config/models.movie-video.json"


def test_switch_clears_only_image_weights_including_partial_downloads(tmp_path):
    catalog = storage.catalog()
    files = {}
    for group in ("movie-image", "movie-video", "moderation"):
        files[group] = []
        for asset in catalog[group]:
            target = tmp_path / asset.path
            target.parent.mkdir(parents=True, exist_ok=True)
            for suffix in ("", ".part", ".part.ranges"):
                f = Path(str(target)+suffix)
                f.write_bytes(b"fixture")
                files[group].append(f)
    assert storage.selection("movie-video") == ["movie-video", "moderation"]
    assert storage.selection("movie-image") == ["movie-image", "moderation"]
    assert set(remove_model.plan(tmp_path, "movie-image", "movie-video")) == set(files["movie-image"])
    saved = tmp_path / "approved.png"
    saved.write_bytes(b"image")
    remove_model.cleanup(tmp_path, "movie-image", "movie-video", apply=True)
    assert all(not f.exists() for f in files["movie-image"])
    assert all(f.exists() for f in files["movie-video"]+files["moderation"]+[saved])
    assert remove_model.plan(tmp_path, "movie-image", "movie-video") == []


def test_movie_graphs_and_catalog():
    default, models = load_models(IMAGE)
    assert default == TIWA and set(models) == {TIWA, EDIT}
    assert load_video_models(IMAGE) == {}
    assert load_models(VIDEO) == (None, {})
    assert list(load_video_models(VIDEO)) == [WEHA]
    assert handoff_target("movie-video", 0, 0, 48000) >= 36000
    image_files = {Path(a.path).name for a in storage.catalog()["movie-image"]}
    assert image_files == {ENCODER, VAE, models[TIWA].checkpoint, models[EDIT].checkpoint}
    settings = dict(prompt="dawn", negative="", seed=9, steps=40, cfg=4, size=(1536, 864))
    graph = build_workflow("txt2img", models[TIWA], **settings)
    assert graph["1"]["inputs"]["unet_name"] == models[TIWA].checkpoint
    assert all(n["class_type"] != "LoadImage" for n in graph.values())
    graph = build_workflow("img2img", models[EDIT], image_name="character.png",
                           extra_names=["costume.png", "city.png"], **settings)
    assert graph["7"]["inputs"]["image3"] == ["12", 0]
    assert graph["12"]["inputs"]["image"] == "city.png"
    assert graph["8"]["inputs"]["image2"] == ["11", 0]
    with pytest.raises(BridgeError):
        build_workflow("txt2img", models[EDIT], **settings)
    spec = load_video_models(VIDEO)[WEHA]
    video_files = {Path(a.path).name for a in storage.catalog()["movie-video"]}
    assert video_files == {LOW, spec.diffusion_model, spec.text_encoder, spec.vae}
    assert image_files.isdisjoint(video_files)
    opts = dict(prompt="dawn", negative="", seed=12, seconds=6, width=1280, height=720)
    with pytest.raises(BridgeError):
        video_graph(spec, **opts)
    graph = video_graph(spec, image_name="selected.png", **opts)
    assert graph["3"]["inputs"]["length"] == 97
    assert graph["3"]["class_type"] == "WanImageToVideo"
    assert graph["8"]["inputs"]["end_at_step"] == graph["9"]["inputs"]["start_at_step"]
    assert graph["9"]["inputs"]["latent_image"] == ["8", 0]
    assert graph["9"]["inputs"]["add_noise"] == "disable"
    assert graph["11"]["inputs"]["unet_name"] == LOW
    assert not any(n["class_type"] == "CheckpointLoaderSimple" for n in graph.values())


def test_movie_bootstrap_plan(tmp_path):
    for profile in ("movie-image", "movie-video"):
        env = dict(os.environ, AICC_LOCAL_ROOT=str(tmp_path), AICC_HOME=str(ROOT),
                   AICC_PROFILE=profile, AICC_PLAN="1")
        result = subprocess.check_output(["bash", ROOT/"launch.sh"], env=env).decode()
        total = sum(a.size for group in storage.selection(profile) for a in storage.catalog()[group])
        assert f"{total} bytes (plan only)" in result


def test_direct_video_install_requires_explicit_removal(tmp_path):
    env = dict(os.environ, AICC_LOCAL_ROOT=str(tmp_path), AICC_HOME=str(ROOT),
               AICC_PROFILE="movie-video", AICC_PLAN="1", AICC_REMOVE="")
    stale = tmp_path / (storage.catalog()["movie-image"][0].path + ".part")
    stale.parent.mkdir(parents=True)
    stale.write_bytes(b"fixture")
    result = subprocess.run(["bash", ROOT/"launch.sh"], env=env, text=True, capture_output=True)
    assert result.returncode and "ยังมีทิวา" in result.stderr
    env["AICC_REMOVE"] = "movie-image"
    output = subprocess.check_output(["bash", ROOT/"launch.sh"], env=env, text=True)
    assert "movie-video ephemeral" in output and ".part" in output
    assert stale.read_bytes() == b"fixture"
