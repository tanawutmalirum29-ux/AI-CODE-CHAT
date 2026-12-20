"""Real HTTP/SQLite lifecycle tests with a local simulated executor, no real GPU."""
import asyncio
import base64
import json
import time
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from comfy_client import ComfyClient
from errors import BridgeError, execution_error
from fake_comfy import FakeComfy, png_bytes
from image_jobs import ImageJobs, JobExecution
from job_store import JobStore, fingerprint, principal
from main import create_app
from models_config import parse_models
from params import ImageRequest
from resource_manager import ResourceManager
from service import ImageService
from settings import Settings

KEY = "test-private-key-" + "x" * 24
AUTH = {"Authorization": "Bearer " + KEY, "X-Bridge-Owner": "owner-alice"}
BODY = {"model": "qwen-rapid-aio-nsfw-v23", "prompt": "A watercolor lighthouse", "size": "512x512"}
CONFIG = {"default_model": BODY["model"], "models": [{"id": BODY["model"], "family": "qwen",
    "checkpoint": "qwen.safetensors", "defaults": {"steps": 4, "cfg_scale": 1.0, "sampler": "euler_ancestral", "scheduler": "beta"}}]}


@pytest.fixture
def rig(tmp_path, monkeypatch):
    cfg = tmp_path / "models.json"
    cfg.write_text(json.dumps(CONFIG))
    monkeypatch.setattr(ResourceManager, "plan", lambda *a, **k: {"profile": "balanced_low_memory", "mode": "auto", "warnings": [], "blockers": [], "resources": {}})
    monkeypatch.setattr(ResourceManager, "observe", lambda *a, **k: {"peakVramBytes": None, "peakRamBytes": None, "resources": {}})
    with FakeComfy(checkpoints=("qwen.safetensors",)) as fake:
        s = Settings(api_key=KEY, comfy_url=fake.url, models_config=cfg, job_dir=tmp_path / "jobs",
                     poll_interval=0.01, job_cancel_timeout=0.08, job_network_grace=0.1,
                     job_disk_reserve_bytes=0, job_download_timeout=0.2)
        yield fake, s


def submit(client, key="first-key-001", body=None, headers=None):
    return client.post("/v1/images/jobs", headers={**(headers or AUTH), "Idempotency-Key": key}, json=body or BODY)


def until(client, job_id, predicate, headers=None, timeout=8):
    end = time.monotonic() + timeout
    last = None
    while time.monotonic() < end:
        response = client.get("/v1/images/jobs/" + job_id, headers=headers or AUTH)
        assert response.status_code == 200, response.text
        last = response.json()
        if predicate(last):
            return last
        time.sleep(0.015)
    raise AssertionError(f"job did not reach expected state: {last}")


def done(client, job_id, **kw):
    return until(client, job_id, lambda row: row["status"] in {"completed", "failed", "cancelled"}, **kw)


def test_accepted_persisted_then_completed_without_long_http(rig):
    fake, s = rig
    fake.delay = 0.6
    app = create_app(s)
    with TestClient(app) as client:
        assert client.get("/v1/capabilities").status_code == 401
        cap = client.get("/v1/capabilities", headers=AUTH).json()
        assert cap["protocol"] == "ai-code-chat.image-jobs.v1"
        started = time.monotonic()
        created = submit(client)
        assert created.status_code == 202, created.text
        assert time.monotonic() - started < 0.5
        job_id = created.json()["id"]
        assert app.state.image_jobs.store.get(job_id)["request"]["seed"] is not None
        # No polling connection remains open while the executor works.
        time.sleep(0.2)
        during = client.get(f"/v1/images/jobs/{job_id}", headers=AUTH).json()
        assert during["progress"] is None  # fake executor emits no WebSocket steps
        result = done(client, job_id)
        assert result["status"] == "completed", result
        assert result["quality"] == {"model": BODY["model"], "steps": 4, "cfg_scale": 1.0,
                                      "sampler": "euler_ancestral", "scheduler": "beta", "batch_size": 1,
                                      "width": 512, "height": 512, "weight_precision": "unchanged"}
        image = client.get(f"/v1/images/jobs/{job_id}/result", headers=AUTH)
        assert base64.b64decode(image.json()["data"][0]["b64_json"]).startswith(b"\x89PNG")
        assert client.get(f"/v1/images/jobs/{job_id}/content/0", headers=AUTH).content.startswith(b"\x89PNG")
        assert BODY["prompt"] not in json.dumps(result) and KEY not in json.dumps(result)
        assert app.state.image_jobs.store.get(job_id)["request"] is None


def test_browser_progress_is_short_lived_read_only_and_origin_bound(rig):
    fake, s = rig
    fake.delay = 0.6
    origin = "https://studio.example"
    with TestClient(create_app(s)) as client:
        job = submit(client).json()
        path = "/v1/images/jobs/" + job["id"]
        assert "progress_ticket" not in client.get(path, headers=AUTH).json()
        headers = {**AUTH, "X-Studio-Progress-Origin": origin}
        assert client.get(path, headers={**headers, "X-Bridge-Owner": "bob"}).status_code == 404
        ticket = client.get(path, headers=headers).json()["progress_ticket"]
        assert len(ticket) == 43
        assert client.get(path + "/result", headers={"Authorization": "Bearer " + ticket}).status_code == 401

        def poll(host=origin, token=ticket):
            return client.post("/v1/images/progress", headers={"Origin": host}, content=token)

        assert poll("https://wrong.example").status_code == 403
        assert poll(token="other").status_code == 403
        current = poll()
        assert current.headers["access-control-allow-origin"] == origin
        assert current.headers["cache-control"] == "no-store"
        assert set(current.json()) == {"status", "stage", "progress"}
        assert done(client, job["id"])["status"] == "completed"
        assert poll().json()["status"] == "completed"
        assert poll().status_code == 403


def test_idempotency_replay_conflict_owner_and_completed_replay(rig):
    fake, s = rig
    with TestClient(create_app(s)) as client:
        first = submit(client).json()
        replay = submit(client).json()
        assert replay["id"] == first["id"]
        assert submit(client, body={**BODY, "prompt": "different"}).status_code == 409
        assert submit(client, key="!").status_code == 400
        done(client, first["id"])
        assert submit(client).json()["id"] == first["id"]
        assert len(fake.prompts) == 1
        bob = {**AUTH, "X-Bridge-Owner": "owner-bob"}
        for suffix in ("", "/result", "/content/0"):
            assert client.get(f"/v1/images/jobs/{first['id']}{suffix}", headers=bob).status_code == 404
        assert client.delete(f"/v1/images/jobs/{first['id']}", headers=bob).status_code == 404
        assert client.get("/v1/images/jobs/by-key/first-key-001", headers=bob).status_code == 404
        assert client.get("/v1/images/jobs/by-key/first-key-001", headers=AUTH).json()["id"] == first["id"]
        other = submit(client, headers=bob).json()
        assert other["id"] != first["id"]
        assert done(client, other["id"], headers=bob)["status"] == "completed"


def test_queue_cancel_does_not_interrupt_other_owner(rig):
    fake, s = rig
    fake.delay = 0.6
    with TestClient(create_app(s)) as client:
        first = submit(client).json()["id"]
        bob = {**AUTH, "X-Bridge-Owner": "owner-bob"}
        second = submit(client, key="second-key-002", headers=bob).json()["id"]
        assert client.delete(f"/v1/images/jobs/{second}", headers=bob).json()["status"] == "cancelled"
        assert done(client, first)["status"] == "completed"
        assert len(fake.prompts) == 1 and not fake.interrupted


def test_lost_submit_response_recovers_key_no_duplicate(rig):
    fake, s = rig
    with TestClient(create_app(s)) as client:
        submit(client)  # deliberately discard the response
        recovered = client.get("/v1/images/jobs/by-key/first-key-001", headers=AUTH).json()
        assert done(client, recovered["id"])["status"] == "completed"
        assert submit(client).json()["id"] == recovered["id"]
        assert len(fake.prompts) == 1


def test_bridge_restart_reattaches_live_prompt_then_recovers_stored_result(rig):
    fake, s = rig
    fake.delay = 0.8
    app = create_app(s)
    with TestClient(app) as client:
        job = submit(client).json()["id"]
        until(client, job, lambda _: bool(fake.prompts))
    assert len(fake.prompts) == 1 and fake.running
    with TestClient(create_app(s)) as client:
        result = done(client, job)
        assert result["status"] == "completed", result
        assert result["metrics"]["recovered_executor"] is True
        assert result["metrics"]["per_image_seconds"] == [None]
        assert len(fake.prompts) == 1
    with TestClient(create_app(s)) as client:
        assert client.get(f"/v1/images/jobs/{job}/result", headers=AUTH).status_code == 200
        assert submit(client).json()["id"] == job
        assert len(fake.prompts) == 1


def test_executor_loss_fails_without_resubmitting_sampling(rig):
    fake, s = rig
    fake.mode = "hang"
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        until(client, job, lambda _: bool(fake.prompts))
    fake.prompts.clear(); fake.running.clear()
    with TestClient(create_app(s)) as client:
        result = done(client, job)
        assert result["status"] == "failed"
        assert result["error"]["code"] == "executor_restarted"
        assert len(fake.prompts) == 0


def test_oom_retry_is_bounded_and_preserves_quality_and_seed(rig):
    fake, s = rig
    fake.oom_remaining = 1
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        result = done(client, job)
        assert result["status"] == "completed", result
        assert result["metrics"]["oom_retries"] == 1
        graphs = list(fake.prompts.values())
        assert len(graphs) == 2
        assert graphs[0] == graphs[1]  # no resolution/precision/sampling change
        fake.oom_remaining = 4
        next_job = submit(client, key="oom-forever-001").json()["id"]
        result = done(client, next_job)
        assert result["status"] == "failed" and result["error"]["code"] == "cuda_oom"
        assert len(fake.prompts) == 4


def test_cancel_unconfirmed_is_nonterminal_and_blocks_gpu_even_after_restart(rig):
    fake, s = rig
    fake.mode = "hang"
    fake.ignore_cancel = True
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        until(client, job, lambda _: bool(fake.prompts))
        client.post(f"/v1/images/jobs/{job}/cancel", headers=AUTH)
        state = until(client, job, lambda row: row["status"] == "cleanup_pending")
        assert state["completed_at"] is None
        second = submit(client, key="blocked-next-001").json()["id"]
        time.sleep(0.1)
        assert len(fake.prompts) == 1
    fake.ignore_cancel = False
    with TestClient(create_app(s)) as client:
        assert done(client, job)["status"] == "cancelled"
        fake.mode = "ok"
        assert done(client, second)["status"] == "completed"
        assert len(fake.prompts) == 2


def test_request_and_comfy_sync_timeouts_do_not_limit_async(rig):
    fake, s = rig
    fake.delay = 0.3
    s = replace(s, request_timeout=0.03, comfy_timeout=0.03)
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        assert done(client, job)["status"] == "completed"


def test_jobs_capacity_and_expired_idempotency_tombstone(rig):
    fake, s = rig
    fake.delay = 0.4
    s = replace(s, queue_max=0)
    app = create_app(s)
    with TestClient(app) as client:
        job = submit(client).json()["id"]
        assert submit(client, key="queue-full-001").status_code == 429
        assert done(client, job)["status"] == "completed"
        # Execute store cleanup in its serialized app loop.
        def expire():
            row = app.state.image_jobs.store.get(job)
            app.state.image_jobs.store.db.execute("UPDATE jobs SET updated=? WHERE id=?", (time.time()-s.job_retention_seconds-1, job))
            app.state.image_jobs.store.db.commit()
            app.state.image_jobs.store.cleanup()
        client.portal.call(expire)
        assert submit(client).status_code == 410
        assert not (s.job_dir / job).exists()


def test_atomic_process_lock_prevents_two_workers(rig):
    _, s = rig
    with TestClient(create_app(s)):
        with pytest.raises(RuntimeError, match="Only one Bridge"):
            with TestClient(create_app(s)):
                pass


def test_cumulative_disk_reservation_prevents_overcommit(tmp_path):
    s = Settings(api_key=KEY, job_dir=tmp_path, max_pixels=1024*1024, job_disk_reserve_bytes=0,
                 job_storage_max_bytes=11*1024*1024)
    store = JobStore(s)
    req = ImageRequest(prompt="one")
    store.create(principal("alice"), "reserve-key-001", req, fingerprint(req))
    with pytest.raises(BridgeError) as exc:
        store.create(principal("alice"), "reserve-key-002", req, fingerprint(req))
    assert exc.value.code == "job_storage_full"
    store.close()


@pytest.mark.parametrize("detail,code", [
    ("CUDA out of memory", "cuda_oom"), ("DefaultCPUAllocator cannot allocate memory", "system_ram_oom"),
    ("no kernel image is available", "unsupported_gpu_architecture"), ("not implemented for Float8", "unsupported_data_type"),
    ("No space left on device", "disk_full"), ("FileNotFoundError", "missing_model"),
    ("Error while deserializing header", "model_loading_failed"), ("missing node type", "missing_node"),
])
def test_execution_error_taxonomy_never_echoes_details(detail, code):
    error = execution_error({"exception_message": detail + " prompt SECRET /private/model"})
    assert error.code == code
    assert "SECRET" not in error.message and "/private" not in error.message


def test_lost_comfy_submit_reply_reconciles_same_prompt(rig, monkeypatch):
    fake, s = rig
    original = ComfyClient.queue_prompt
    async def lost(self, workflow, client_id):
        await original(self, workflow, client_id)
        raise BridgeError(502, "comfyui_unavailable", "simulated lost acknowledgement")
    monkeypatch.setattr(ComfyClient, "queue_prompt", lost)
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        assert done(client, job)["status"] == "completed"
        assert len(fake.prompts) == 1


def test_temporary_history_and_download_disconnects_never_regenerate(rig, monkeypatch):
    fake, s = rig
    s = replace(s, job_network_grace=0.5, job_download_timeout=0.5)
    original_history, original_fetch = ComfyClient.history, ComfyClient.fetch_image
    counters = {"history": 0, "fetch": 0}
    async def history(self, pid):
        counters["history"] += 1
        if counters["history"] < 3:
            raise BridgeError(502, "comfyui_unavailable", "temporary history disconnect")
        return await original_history(self, pid)
    async def fetch(self, ref, **kwargs):
        counters["fetch"] += 1
        if counters["fetch"] < 3:
            raise BridgeError(502, "comfyui_unavailable", "temporary download disconnect")
        return await original_fetch(self, ref, **kwargs)
    monkeypatch.setattr(ComfyClient, "history", history)
    monkeypatch.setattr(ComfyClient, "fetch_image", fetch)
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        assert done(client, job)["status"] == "completed"
        assert len(fake.prompts) == 1
        assert counters == {"history": 3, "fetch": 3}


def test_only_observed_progress_is_exposed_and_other_prompt_ignored(rig, monkeypatch):
    fake, s = rig
    fake.delay = 0.3
    async def events(self, client_id, callback, ready):
        ready.set()
        while not fake.prompts:
            await asyncio.sleep(0.005)
        await asyncio.sleep(0.02)
        pid = next(iter(fake.prompts))
        callback({"type": "executing", "data": {"prompt_id": pid, "node": "5"}})
        callback({"type": "progress", "data": {"prompt_id": pid, "node": "5", "value": 1, "max": 4}})
        callback({"type": "progress", "data": {"prompt_id": "somebody-else", "value": 4, "max": 4}})
        callback({"type": "progress", "data": {"prompt_id": pid, "value": 1, "max": float("inf")}})
        await asyncio.Future()
    monkeypatch.setattr(ComfyClient, "watch_events", events)
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        progress = until(client, job, lambda row: row["progress"] == 25)
        assert progress["stage"] == "processing"
        assert progress["progress_scope"] == "current_node"
        assert progress["step"] == 1 and progress["total_steps"] == 4
        assert done(client, job)["status"] == "completed"


@pytest.mark.parametrize("phase,error", [("loading_model", "model_loading_timeout"), ("processing", "no_progress_timeout")])
def test_watchdog_distinguishes_loading_and_silent_processing(rig, monkeypatch, phase, error):
    fake, s = rig
    fake.mode = "hang"
    s = replace(s, job_load_timeout=0.12, job_no_progress_timeout=0.08)
    if phase == "processing":
        async def events(self, client_id, callback, ready):
            ready.set()
            while not fake.prompts:
                await asyncio.sleep(0.005)
            await asyncio.sleep(0.02)
            callback({"type": "executing", "data": {"prompt_id": next(iter(fake.prompts)), "node": "5"}})
            await asyncio.Future()
        monkeypatch.setattr(ComfyClient, "watch_events", events)
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        result = done(client, job)
        assert result["status"] == "failed" and result["error"]["code"] == error, result
        assert not fake.running and len(fake.interrupted) == 1


def test_absolute_job_limit_applies_even_with_observed_progress(rig, monkeypatch):
    fake, s = rig
    fake.mode = "hang"
    s = replace(s, job_max_seconds=0.2, job_load_timeout=10, job_no_progress_timeout=0.1)
    async def events(self, client_id, callback, ready):
        ready.set()
        while not fake.prompts:
            await asyncio.sleep(0.005)
        pid = next(iter(fake.prompts))
        while True:
            callback({"type": "progress", "data": {"prompt_id": pid, "value": 1, "max": 4}})
            await asyncio.sleep(0.02)
    monkeypatch.setattr(ComfyClient, "watch_events", events)
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        result = done(client, job)
        assert result["status"] == "failed" and result["error"]["code"] == "processing_timeout"
        assert not fake.running


def test_recovered_queued_job_expires_without_gpu_cost(rig):
    fake, s = rig
    store = JobStore(s)
    req = ImageRequest(prompt="queued", model=BODY["model"])
    row = store.create(principal("owner-alice"), "past-queued-001", req, fingerprint(req))
    store.update(row["id"], created_at=time.time() - s.job_queue_timeout - 1)
    store.close()
    with TestClient(create_app(s)) as client:
        result = done(client, row["id"])
        assert result["error"]["code"] == "queue_timeout"
        assert result["metrics"]["generation_seconds"] == 0
        assert not fake.prompts


def test_edit_and_inpaint_jobs_persist_reference_and_preserve_background(rig):
    fake, s = rig
    from PIL import Image
    import io
    original = png_bytes((210, 20, 30), (64, 64))
    mask = Image.new("RGBA", (64, 64), (0, 0, 0, 255))
    mask.paste((0, 0, 0, 0), (0, 0, 32, 64))
    buf = io.BytesIO(); mask.save(buf, format="PNG")
    with TestClient(create_app(s)) as client:
        for key, files in (("reference-001", [("image", ("ref.png", original, "image/png"))]),
                           ("inpaint-job-1", [("image", ("ref.png", original, "image/png")), ("mask", ("mask.png", buf.getvalue(), "image/png"))])):
            response = client.post("/v1/images/jobs/edits", headers={**AUTH, "Idempotency-Key": key},
                                   data={**BODY, "size": "64x64"}, files=files)
            assert response.status_code == 202, response.text
            job = response.json()["id"]
            assert done(client, job)["status"] == "completed"
            data = client.get(f"/v1/images/jobs/{job}/content/0", headers=AUTH).content
            if key == "inpaint-job-1":
                image = Image.open(io.BytesIO(data)).convert("RGB")
                assert image.getpixel((60, 32)) == (210, 20, 30)
                assert image.getpixel((4, 32)) == (10, 120, 200)


def test_identical_seed_jobs_refresh_output_filename_without_reloading_model(rig, monkeypatch):
    fake, s = rig
    original = ComfyClient.fetch_image
    # Model the real executor's UI-output cache: once Bridge has consumed and
    # removed an output, reusing its exact save-node inputs yields a missing file.
    consumed = set()
    async def cached_fetch(self, ref, **kwargs):
        pid = ref.filename.rsplit('.', 1)[0]
        graph = fake.prompts[pid]
        output = next(n for n in graph.values() if n.get("class_type") in ("SaveImage", "PreviewImage"))
        signature = json.dumps(output, sort_keys=True)
        if signature in consumed:
            raise BridgeError(502, "comfyui_error", "cached output file has already been removed")
        consumed.add(signature)
        return await original(self, ref, **kwargs)
    monkeypatch.setattr(ComfyClient, "fetch_image", cached_fetch)
    with TestClient(create_app(s)) as client:
        one = submit(client, key="fixed-seed-first", body={**BODY, "seed": 42}).json()["id"]
        two = submit(client, key="fixed-seed-second", body={**BODY, "seed": 42}).json()["id"]
        first, second = done(client, one), done(client, two)
        assert first["status"] == second["status"] == "completed"
        assert first["metrics"]["cold_start"] is True
        assert second["metrics"]["cold_start"] is False
        assert len(fake.free_calls) == 1
        graphs = list(fake.prompts.values())
        for graph in graphs:
            for node in graph.values():
                if node.get("class_type") == "SaveImage":
                    node["inputs"].pop("filename_prefix")
        assert graphs[0] == graphs[1]  # output identity changed; inference did not


def test_failed_model_load_does_not_claim_warm_cache_on_next_job(rig):
    fake, s = rig
    fake.mode = "error"
    app = create_app(s)
    with TestClient(app) as client:
        one = submit(client).json()["id"]
        assert done(client, one)["status"] == "failed"
        assert app.state.service.comfy._loaded_model_id is None
        fake.mode = "ok"
        two = submit(client, key="after-failure-001").json()["id"]
        result = done(client, two)
        assert result["status"] == "completed"
        assert result["metrics"]["cold_start"] is None
        assert result["metrics"]["cache_state"] == "unknown"
        assert app.state.service.comfy._loaded_model_id == BODY["model"]


def test_missing_save_node_fails_explicitly_before_gpu_submission(rig):
    fake, s = rig
    fake.unavailable_nodes.add("SaveImage")
    with TestClient(create_app(s)) as client:
        one = submit(client).json()["id"]
        result = done(client, one)
        assert result["status"] == "failed"
        assert len(fake.prompts) == 0


def test_restart_with_missing_input_stops_old_prompt_before_next_job(rig):
    fake, s = rig
    fake.mode = "hang"
    with TestClient(create_app(s)) as client:
        response = client.post("/v1/images/jobs/edits", headers={**AUTH, "Idempotency-Key": "lost-input-001"},
                               data=BODY, files={"image": ("reference.png", png_bytes(), "image/png")})
        job = response.json()["id"]
        until(client, job, lambda _: bool(fake.prompts))
    (s.job_dir / job / "input_0.bin").unlink()
    with TestClient(create_app(s)) as client:
        result = done(client, job)
        assert result["status"] == "failed"
        assert not fake.running and len(fake.interrupted) == 1
        fake.mode = "ok"
        next_job = submit(client, key="after-input-loss").json()["id"]
        assert done(client, next_job)["status"] == "completed"


def test_disk_full_after_generation_is_typed_and_gpu_slot_reusable(rig, monkeypatch):
    fake, s = rig
    original = JobStore.save_output
    def full(self, *args):
        raise BridgeError(507, "disk_full", "simulated disk full")
    monkeypatch.setattr(JobStore, "save_output", full)
    with TestClient(create_app(s)) as client:
        job = submit(client).json()["id"]
        result = done(client, job)
        assert result["status"] == "failed" and result["error"]["code"] == "disk_full"
        monkeypatch.setattr(JobStore, "save_output", original)
        next_job = submit(client, key="after-disk-full").json()["id"]
        assert done(client, next_job)["status"] == "completed"
        assert len(fake.prompts) == 2


def direct_grant(client, key, *parts, origin="https://studio.example", auth=AUTH):
    import hashlib
    manifest = [{"size": len(part), "sha256": hashlib.sha256(part).hexdigest()} for part in parts]
    return client.post("/v1/images/direct/grant", headers={**auth, "Idempotency-Key": key,
                       "X-Studio-Progress-Origin": origin}, json=manifest)


def test_direct_grant_scope_integrity_and_recovery(rig):
    fake, s = rig
    origin = {"Origin": "https://studio.example"}
    key = "direct-single-key"
    claim = {**AUTH, "Idempotency-Key": key}
    command = json.dumps(BODY).encode()
    prefix = "/v1/images/direct"
    with TestClient(create_app(s)) as client:
        assert client.get("/v1/capabilities", headers=AUTH).json()["image_jobs"]["studio_direct"] == 1
        assert direct_grant(client, key, command, auth={}).status_code == 401
        assert direct_grant(client, key, command, origin="http://studio.example").status_code == 400
        assert client.post(prefix + "/claim", headers=origin).status_code == 401
        grant = direct_grant(client, key, command)
        assert "access-control-allow-origin" not in grant.headers
        token = grant.json()["ticket"].encode()
        send = lambda data, headers=origin: client.post(prefix, headers=headers, content=token + data)
        assert send(command, {"Origin": "https://other.example"}).status_code == 403
        assert send(command[:-1]).status_code == 400
        assert send(command.replace(b"watercolor", b"watercolou")).status_code == 400
        assert client.get("/v1/images/jobs/by-key/" + key, headers=AUTH).status_code == 404
        sent = send(command)
        assert sent.status_code == 202 and set(sent.json()) == {"ticket"}
        assert sent.headers["access-control-allow-origin"] == origin["Origin"]
        assert send(command).status_code == 403
        ticket = sent.json()["ticket"]
        assert client.post(prefix + "/content/0", headers=origin, content=ticket).status_code == 403
        assert client.post(prefix + "/claim", headers={**claim, "X-Bridge-Owner":"other"}).json()["job"] is None
        job = client.post(prefix + "/claim", headers=claim).json()["job"]
        assert submit(client, key).json()["id"] == job["id"]
        assert done(client, job["id"])["status"] == "completed"
        terminal = client.post(prefix + "/progress", headers=origin, content=ticket)
        assert terminal.json()["image_count"] == 1
        assert client.post(prefix + "/progress", headers=origin, content=ticket).status_code == 403
        content = terminal.json()["content_ticket"]
        assert client.post(prefix + "/content/0", content=content).status_code == 403
        assert client.post(prefix + "/content/-1", headers=origin, content=content).status_code == 404
        image = client.post(prefix + "/content/0", headers=origin, content=content)
        assert image.headers["cache-control"] == "no-store"
        assert image.content == client.get("/v1/images/jobs/" + job["id"] + "/content/0", headers=AUTH).content
        assert KEY not in sent.text + terminal.text and BODY["prompt"] not in terminal.text


def test_direct_reference_mask_expiry_and_revocation(rig, monkeypatch):
    _, s = rig
    app = create_app(s)
    origin = {"Origin": "https://studio.example"}
    key = "direct-edit-key"
    command, image, mask = json.dumps(BODY).encode(), b"original", b"mask"
    calls = []

    async def collect(req, owner, idem):
        calls.append((req, owner, idem))
        return {"id": "direct-job"}

    monkeypatch.setattr(app.state.image_jobs, "submit", collect)
    prefix = "/v1/images/direct"
    with TestClient(app) as client:
        def grant():
            return direct_grant(client, key, command, image, mask).json()["ticket"].encode()

        def send(ticket, data=image):
            return client.post(prefix, headers=origin, content=ticket + command + data + mask)

        ticket = grant()
        assert send(ticket, b"replaced").status_code == 400
        claim = client.post(prefix + "/claim", headers={**AUTH, "Idempotency-Key": key})
        assert claim.json() == {"job": None}
        assert send(ticket).status_code == 403 and not calls
        ticket = grant()
        with patch("direct_images.time", **{"monotonic.return_value": time.monotonic() + 91}):
            assert send(ticket).status_code == 403
        assert send(grant()).status_code == 202
        assert len(calls) == 1
        req, owner, idem = calls[0]
        assert req.images == [image] and req.mask == mask and req.prompt == BODY["prompt"]
        assert owner == principal("owner-alice") and idem == key
