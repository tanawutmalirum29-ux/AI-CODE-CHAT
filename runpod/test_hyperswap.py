"""Contract and media tests without model weights. No simulated GPU inference."""
import asyncio
import io
import json
import secrets
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import hyperswap_api as api  # noqa: E402
import hyperswap_media as media  # noqa: E402


@pytest.fixture
def service(tmp_path):
    key = "sk-" + secrets.token_urlsafe(36)
    (tmp_path / "api.key").write_text(key)
    app = api.create_app(tmp_path, "cpu")
    with TestClient(app) as client:
        client.headers.update({"Authorization": "Bearer " + key, "x-bridge-owner": "one"})
        yield client, app.state.queue


def put(client, raw, kind="image"):
    response = client.post("/v1/uploads", json={"consent": True, "size": len(raw), "type": kind})
    assert response.status_code == 201
    uid = response.json()["id"]
    path = "/v1/uploads/" + uid
    headers = {"content-type": "application/octet-stream"}
    assert client.put(path + "?offset=1", content=raw[:1], headers=headers).status_code == 409
    assert client.put(path + "?offset=0", content=raw[:3], headers=headers).json()["offset"] == 3
    result = client.put(path + "?offset=3", content=raw[3:], headers=headers)
    return uid, result


def image():
    stream = io.BytesIO()
    Image.new("RGB", (128, 128), color="green").save(stream, "PNG")
    return stream.getvalue()


def wait(client, uid, statuses):
    for _ in range(150):
        job = client.get("/v1/jobs/" + uid).json()
        if job["status"] in statuses:
            return job
        time.sleep(0.02)
    pytest.fail("job state timeout")


def test_auth_limits_content_and_consent(service):
    client, queue = service
    assert client.get("/health").json()["inference_verified"] is False
    for method, path in (("GET", "models"), ("GET", "capabilities"), ("POST", "uploads"),
                         ("GET", "jobs"), ("POST", "detect"), ("GET", "jobs/x/result"),
                         ("POST", "videos/face-swap"), ("POST", "images/face-swap")):
        assert client.request(method, "/v1/" + path, headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert client.get("/v1/capabilities").json()["resolutions"] == [480, 720, 1080]
    assert client.get("/v1/models").json()["data"][0]["id"] == media.MODEL
    assert client.post("/v1/uploads", json={"type": "video", "size": 125}).status_code == 400
    assert client.post("/v1/uploads", json={"consent": True, "type": "video", "size": 2**30}).status_code == 413
    uid, invalid = put(client, b"this is not an image")
    assert invalid.status_code == 422 and not (queue.inputs / uid).exists()
    source, _ = put(client, image())
    target, _ = put(client, b"not a container", "video")
    data = {"consent": True, "sources": [source], "target": target, "time": 0}
    assert client.post("/v1/detect", json=data, headers={"x-bridge-owner": "another"}).status_code == 404
    jid = client.post("/v1/detect", json=data).json()["id"]
    assert wait(client, jid, ["failed"])["error"] == "invalid_video"
    assert client.get("/v1/jobs/" + jid + "/result").status_code == 409
    assert client.delete("/v1/uploads").status_code == 200
    assert not list(queue.inputs.iterdir())


def test_exclusive_cancel_recovery_and_privacy(service, monkeypatch):
    client, queue = service
    # A real sleeping child tests process group cancellation, with no generated result.
    async def sleep_child(home, provider, work, inputs, opts, update):
        update("checking")
        await media.run([sys.executable, "-c", "import time;time.sleep(30)"])

    monkeypatch.setattr(api, "process", sleep_child)
    src, _ = put(client, image())
    target, _ = put(client, image())
    data = {"consent": True, "sources": [src], "target": target}
    a, b = [client.post("/v1/detect", json=data).json()["id"] for _ in range(2)]
    wait(client, a, ["running"])
    assert wait(client, b, ["queued"])["progress"] is None
    assert client.delete("/v1/uploads").status_code == 409
    assert client.delete("/v1/jobs/" + a).status_code == 409
    other = {"x-bridge-owner": "two"}
    assert not client.get("/v1/jobs", headers=other).json()["jobs"]
    for method, suffix in (("GET", ""), ("GET", "/result"), ("POST", "/cancel"), ("DELETE", "")):
        assert client.request(method, "/v1/jobs/" + a + suffix, headers=other).status_code == 404
    for uid in [b, a]:
        assert client.post("/v1/jobs/" + uid + "/cancel").status_code == 200
        assert wait(client, uid, ["cancelled"])["progress"] is None
        assert not (queue.jobs / uid / "work").exists()
    assert client.delete("/v1/uploads").is_success


def test_restart_and_install_keep_finished_results(tmp_path):
    queue = api.Queue(tmp_path, "cpu", 1080)
    for n, state in enumerate(["running", "queued", "cancelling", "completed"]):
        path = queue.jobs / str(n).zfill(32)
        path.mkdir()
        api.write_record(path, {"id": path.name, "status": state, "kind": "swap",
                                "created": n, "finished": time.time(), "owner": "one",
                                "options": {"target": "target", "sources": []}})
    (path / "result.png").write_bytes(image())
    queue.restore()
    assert queue.pending.qsize() == 2
    queue.restore(cancel=True)
    assert sorted(job["status"] for _, job in api.entries(queue.jobs)) == ["cancelled"] * 3 + ["completed"]
    assert (path / "result.png").read_bytes() == image()
    record = api.read_record(queue.jobs, path.name, "one")
    record["finished"] = 0
    api.write_record(path, record)
    queue.sweep()
    assert not path.exists()


def test_resources_bounds_and_real_progress():
    assert media.progress_line(b"analysing: 80%|=== | 8/10") is None
    assert media.progress_line(b"processing: 30%|=  | 3/10 [00:01<00:03]") == (3, 10)
    assert media.progress_line(b"processing: 30%|=  | 13/10") is None
    stats = {"vram_mib": 120, "ram_mib": 10000, "disk_mib": 20000}
    with pytest.raises(media.MediaError, match="insufficient_vram"):
        media.require_capacity(stats)
    with pytest.raises(media.MediaError, match="insufficient_disk"):
        media.require_capacity({**stats, "vram_mib": 16000}, 1920 * 1080, 3600)
    with pytest.raises(media.MediaError, match="invalid_range"):
        media.clip({"fps": 30, "count": 60}, {"start": 2.1, "end": 2})
    assert media.dimensions({"width": 1080, "height": 1920}, 720) == (720, 1280)


@pytest.mark.skipif(not shutil.which("ffprobe") or not shutil.which("ffmpeg"), reason="Requires system FFmpeg")
def test_real_ffmpeg_clip_audio_and_timing(tmp_path):
    raw = tmp_path / "upload"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=24",
                    "-f", "lavfi", "-i", "sine=frequency=600", "-t", "2", "-c:v", "libx264", "-c:a",
                    "aac", "-f", "mov", str(raw)], check=True)
    target = tmp_path / "target.mp4"
    info = asyncio.run(media.normalize_video(raw, target, 1080))
    actual = asyncio.run(media.finalize_video(target, raw, tmp_path / "result.mp4", info, 12, 36, 480))
    assert actual["count"] == 24 and actual["fps"] == 24
    assert actual["audio_duration"] == pytest.approx(1, abs=0.1)
    assert abs(actual["offset"]) < 0.08


def test_pinned_manifest_and_takeover_identity(tmp_path, monkeypatch):
    manifest = json.loads((HERE / "hyperswap-models.json").read_text())
    assert len(manifest) == 13
    assert manifest[media.MODEL + ".onnx"]["license"] == "ResearchRAIL"
    assert all(len(item["sha256"]) == 64 for item in manifest.values())
    from hyperswap_ownership import swap_service
    monkeypatch.setenv("RUNPOD_POD_ID", "thispod")
    (tmp_path / "ns").mkdir()
    (tmp_path / "ns/pid").symlink_to("/proc/self/ns/pid")
    args = [b"python3", b"/workspace/ComfyUI/main.py"]
    (tmp_path / "environ").write_bytes(b"RUNPOD_POD_ID=otherpod\0")
    assert not swap_service(tmp_path, args)
    (tmp_path / "environ").write_bytes(b"RUNPOD_POD_ID=thispod\0")
    assert swap_service(tmp_path, args)
    assert not swap_service(tmp_path, [b"nginx", b"serve"])
    assert not swap_service(tmp_path, [b"python", b"/usr/bin/service.py"])


def test_memory_failure_survives_progress_parser():
    command = [sys.executable, "-c", "print('CUDA out of memory'); raise SystemExit(1)"]
    with pytest.raises(media.MediaError, match="out_of_memory"):
        asyncio.run(media.run(command, update=lambda *_args, **_kw: None))
