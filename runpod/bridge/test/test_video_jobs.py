from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from errors import BridgeError
from job_store import principal
from settings import Settings
from video_models import VideoModelSpec
from video_service import VideoService
from gpu_control import GPUManager


class Backend:
    def __init__(self, complete=True, settled=True):
        self.complete = complete
        self.settled = settled
        self.active = set()
        self.submitted = []
        self.workflows = []
        self.cancelled = []
        self.call_timeout = 0.01
        self.callback = None
        self.video = b"\x00\x00\x00\x18ftypisom" + bytes(100)

    async def activate_model(self, model):
        return True

    def note_model_completed(self, model):
        self._loaded_model_id = model

    def mark_model_unknown(self):
        self._loaded_model_id = None

    async def watch_events(self, client_id, callback, ready):
        self.callback = callback
        ready.set()
        await asyncio.Event().wait()

    async def queue_prompt(self, workflow, client_id):
        pid = "prompt-" + str(len(self.submitted))
        self.submitted.append((pid, client_id))
        self.workflows.append(workflow)
        self.active.add(pid)
        return pid

    async def find_client_prompt(self, client_id):
        return next((pid for pid, client in self.submitted if client == client_id), None)

    async def history(self, pid):
        if not self.complete:
            return None
        self.active.discard(pid)
        return {"status": {"completed": True}, "outputs": {"11": {"images": [
            {"filename": "video.mp4", "subfolder": "bridge", "type": "output"}]}}}

    async def fetch_video(self, ref):
        return self.video

    async def cancel_and_wait(self, pid, timeout):
        self.cancelled.append(pid)
        if self.settled:
            self.active.discard(pid)
        return self.settled

    async def queue_state(self):
        return {"queue_running": [[0, pid] for pid in self.active], "queue_pending": []}


class Slots:
    def __init__(self):
        self._slots = asyncio.Queue()
        self._slots.put_nowait(0)
        self.quarantined = []

    async def acquire_gpu_slot(self, deadline):
        return await asyncio.wait_for(self._slots.get(), max(0, deadline - time.monotonic()))

    def release_gpu_slot(self, slot):
        self._slots.put_nowait(slot)

    def _quarantine(self, slot, pid, context=None):
        self.quarantined.append((slot, pid))


def service(tmp_path, backend=None, slots=None):
    settings = Settings(api_key="k" * 32, job_dir=tmp_path / "images", poll_interval=0.001,
                        job_cancel_timeout=0.02, job_disk_reserve_bytes=0)
    model = VideoModelSpec(id="wan-2.2-ti2v-5b", display_name="Wan", diffusion_model="wan.safetensors",
                          text_encoder="clip.safetensors", vae="vae.safetensors")
    slots = slots or Slots()
    slots.comfy, slots.mali, slots.gpu = backend or Backend(), None, GPUManager()
    return VideoService(settings, slots.comfy, slots, {model.id: model}, output_dir=tmp_path / "videos")


FIELDS = {"model": "wan-2.2-ti2v-5b", "prompt": "paper kite", "size": "640x640", "seconds": "1"}


async def wait_for(predicate):
    for _ in range(100):
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("job did not reach expected state")


def test_completed_video_owner_and_result_survive_restart(tmp_path):
    async def run():
        svc = service(tmp_path)
        alice, bob = principal("alice"), principal("bob")
        result = await svc.submit(FIELDS, None, owner=alice)
        assert result["progress"] is None
        job_id = result["id"]
        await wait_for(lambda: svc.jobs[job_id]["status"] == "completed")
        assert svc.status(job_id, bob) is None
        assert svc.result(job_id, bob) is None
        assert await svc.cancel(job_id, bob) is None
        data = svc.result(job_id, alice)["path"].read_bytes()
        await svc.close()
        reloaded = service(tmp_path)
        await reloaded.start()
        assert reloaded.status(job_id, alice)["status"] == "completed"
        assert reloaded.result(job_id, alice)["path"].read_bytes() == data
        assert len(reloaded.comfy.submitted) == 0
        await reloaded.close()
    asyncio.run(run())


def test_video_no_fake_progress_and_owned_targeted_cancel(tmp_path):
    async def run():
        backend = Backend(complete=False)
        svc = service(tmp_path, backend)
        alice, bob = principal("alice"), principal("bob")
        result = await svc.submit(FIELDS, None, owner=alice)
        job_id = result["id"]
        await wait_for(lambda: bool(svc.jobs[job_id]["prompt_id"]))
        assert svc.status(job_id, alice)["progress"] is None
        assert await svc.cancel(job_id, bob) is None
        assert backend.cancelled == []
        backend.callback({"type": "progress", "data": {"prompt_id": "unrelated", "value": 8, "max": 10}})
        assert svc.status(job_id, alice)["progress"] is None
        backend.callback({"type": "progress", "data": {"prompt_id": svc.jobs[job_id]["prompt_id"], "value": 8, "max": 20}})
        assert svc.status(job_id, alice)["progress"] == 40
        await svc.cancel(job_id, alice)
        await wait_for(lambda: svc.jobs[job_id]["status"] == "cancelled")
        assert backend.cancelled == [svc.jobs[job_id]["prompt_id"]]
        assert svc.image_service._slots.qsize() == 1
        await svc.close()
    asyncio.run(run())


def test_unconfirmed_cancel_quarantines_slot(tmp_path):
    async def run():
        backend, slots = Backend(complete=False, settled=False), Slots()
        svc = service(tmp_path, backend, slots)
        created = await svc.submit(FIELDS, None)
        job_id = created["id"]
        await wait_for(lambda: bool(svc.jobs[job_id]["prompt_id"]))
        await svc.cancel(job_id)
        await wait_for(lambda: bool(slots.quarantined))
        assert slots._slots.qsize() == 0
        assert svc.status(job_id)["cleanup_pending"] is True
        assert svc.status(job_id)["status"] == "processing"
        await svc.close()
    asyncio.run(run())


def test_queued_video_restart_is_failed_not_replayed(tmp_path):
    async def run():
        slots = Slots()
        await slots._slots.get()
        svc = service(tmp_path, slots=slots)
        created = await svc.submit(FIELDS, None)
        record = json.loads((svc.output_dir / (created["id"] + ".json")).read_text())
        assert record["status"] == "queued"
        # Simulate process loss by constructing from durable queued record.
        reloaded = service(tmp_path)
        await reloaded.start()
        assert reloaded.status(created["id"])["status"] == "failed"
        assert reloaded.status(created["id"])["error_code"] == "executor_interrupted"
        assert reloaded.comfy.submitted == []
        await svc.close()
        await reloaded.close()
    asyncio.run(run())


def test_storage_bounds_and_shared_admission(tmp_path):
    async def run():
        svc = service(tmp_path)
        object.__setattr__(svc.s, "job_storage_max_bytes", 100)
        with pytest.raises(BridgeError) as error:
            await svc.submit(FIELDS, None)
        assert error.value.code == "job_storage_full"
        assert svc.comfy.submitted == []
        object.__setattr__(svc.s, "job_storage_max_bytes", 10 * 1024 ** 3)
        svc.image_service.image_jobs = SimpleNamespace(store=SimpleNamespace(records=lambda: [{"status": "processing"}] * 5))
        with pytest.raises(BridgeError) as error:
            await svc.submit(FIELDS, None)
        assert error.value.code == "queue_full"
        await svc.close()
    asyncio.run(run())


def test_video_output_prefix_prevents_reusing_deleted_cached_output(tmp_path):
    async def run():
        svc = service(tmp_path)
        first = await svc.submit(FIELDS, None)
        await wait_for(lambda: svc.jobs[first["id"]]["status"] == "completed")
        second = await svc.submit(FIELDS, None)
        await wait_for(lambda: svc.jobs[second["id"]]["status"] == "completed")
        prefixes = [wf["11"]["inputs"]["filename_prefix"] for wf in svc.comfy.workflows]
        assert prefixes == ["bridge/video_" + first["id"], "bridge/video_" + second["id"]]
        assert prefixes[0] != prefixes[1]
        await svc.close()
    asyncio.run(run())


def test_cleanup_persistence_failure_keeps_gpu_slot_quarantined(tmp_path):
    async def run():
        backend, slots = Backend(complete=False, settled=False), Slots()
        svc = service(tmp_path, backend, slots)
        slot = await slots._slots.get()
        job = {"id": "12345678-1234-1234-1234-123456789abc", "prompt_id": "owned-prompt",
               "submission_started": True, "status": "processing", "created_at": time.time()}
        backend.active.add("owned-prompt")
        def cannot_persist(_job):
            raise BridgeError(507, "disk_full", "disk full")
        svc._persist = cannot_persist
        assert await svc._cleanup_failed(job, slot, "failed", "disk_full", "disk full") is True
        assert slots._slots.empty()
        assert slots.quarantined == [(slot, "owned-prompt")]
        await svc.close()
    asyncio.run(run())
