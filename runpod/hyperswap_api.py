"""One authenticated, durable queue per dedicated HyperSwap Pod."""
import asyncio
import base64
import fcntl
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import sys
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from hyperswap_media import (
    CHUNK,
    IMAGE_LIMIT,
    MIB,
    MODEL,
    VIDEO_LIMIT,
    MediaError,
    clip,
    normalize_image,
    process,
    resources,
)

TERMINAL = {"completed", "cancelled", "failed"}
UPLOAD_TTL, RESULT_TTL = 1800, 3600
ID = re.compile(r"[0-9a-f]{32}")


def require(condition, reason="invalid_request", status=400):
    if not condition:
        raise HTTPException(status, reason)


def write_record(folder, data):
    path = folder / "record.tmp"
    with path.open("w") as stream:
        json.dump(data, stream, allow_nan=False)
        stream.flush()
        os.fsync(stream.fileno())
    path.replace(folder / "record.json")


def read_record(root, uid, owner):
    require(isinstance(uid, str) and ID.fullmatch(uid), "not_found", 404)
    try:
        record = json.loads((root / uid / "record.json").read_text())
    except FileNotFoundError:
        raise HTTPException(404, "not_found")
    require(record["owner"] == owner, "not_found", 404)
    return record


def entries(root):
    for folder in root.iterdir():
        if folder.is_dir() and not folder.is_symlink() and ID.fullmatch(folder.name):
            record = folder / "record.json"
            if record.exists():
                yield folder, json.loads(record.read_text())


def public(job):
    return {k: v for k, v in job.items() if k not in ("owner", "options")}


def finish(job, status, **values):
    job.update(status=status, stage=status, finished=time.time(), **values)


class Queue:
    def __init__(self, home, provider, limit):
        self.home, self.provider, self.limit = home, provider, limit
        self.jobs, self.inputs = home / "jobs", home / "inputs"
        for path in (self.jobs, self.inputs):
            path.mkdir(exist_ok=True, mode=0o700)
        self.pending: asyncio.Queue[tuple[str, str]] = asyncio.Queue()
        self.writing = set()
        self.running = None
        self.task: asyncio.Task | None = None

    def restore(self, cancel=False):
        for folder, job in sorted(entries(self.jobs), key=lambda item: item[1]["created"]):
            shutil.rmtree(folder / "work", ignore_errors=True)
            if job["status"] not in TERMINAL:
                if cancel or job["status"] == "cancelling":
                    finish(job, "cancelled")
                else:
                    job.update(status="queued", stage="queued", frames=None, total=None, progress=None, eta=None)
                    self.pending.put_nowait((job["id"], job["owner"]))
                write_record(folder, job)
        if not cancel:
            self.sweep()

    def sweep(self):
        now = time.time()
        active = set(self.writing)
        for folder, job in entries(self.jobs):
            if job["status"] not in TERMINAL:
                active.update([job["options"]["target"], *job["options"]["sources"]])
            elif now - job["finished"] > (UPLOAD_TTL if job["kind"] == "detect" else RESULT_TTL):
                shutil.rmtree(folder)
        for folder, data in entries(self.inputs):
            if folder.name not in active and now - data["updated"] > UPLOAD_TTL:
                shutil.rmtree(folder)

    def upload(self, owner, video, size):
        require(type(size) is int and 0 < size <= (VIDEO_LIMIT if video else IMAGE_LIMIT), "upload_limit", 413)
        require(sum(1 for _ in entries(self.inputs)) < 48, "upload_limit", 429)
        require(shutil.disk_usage(self.home).free > size + 1024 * MIB, "insufficient_disk", 507)
        uid = secrets.token_hex(16)
        folder = self.inputs / uid
        folder.mkdir(mode=0o700)
        write_record(folder, {"owner": owner, "video": video, "size": size, "ready": False, "updated": time.time()})
        return uid

    def submit(self, owner, options):
        require(sum(j["status"] not in TERMINAL for _, j in entries(self.jobs)) < 8, "queue_full", 429)
        for uid in [options["target"], *options["sources"]]:
            data = read_record(self.inputs, uid, owner)
            require(data["ready"] and data["video"] == (uid == options["target"] and options["video"]))
            data["updated"] = time.time()
            write_record(self.inputs / uid, data)
        jid = secrets.token_hex(16)
        (self.jobs / jid).mkdir(mode=0o700)
        job = {"id": jid, "owner": owner, "kind": options["kind"], "video": options["video"], "options": options,
                   "created": time.time(), "status": "queued", "stage": "queued", "frames": None, "total": None, "progress": None, "eta": None}
        write_record(self.jobs / jid, job)
        self.pending.put_nowait((jid, owner))
        return public(job)

    def cancel(self, job):
        if job["status"] not in TERMINAL:
            if self.running == job["id"] and self.task:
                job.update(status="cancelling", stage="cancelling")
                self.task.cancel()
            else:
                finish(job, "cancelled")
            write_record(self.jobs / job["id"], job)
        return public(job)

    async def worker(self):
        while True:
            try:
                jid, owner = await asyncio.wait_for(self.pending.get(), timeout=30)
            except TimeoutError:
                self.sweep()
                continue
            try:
                job = read_record(self.jobs, jid, owner)
            except HTTPException:
                continue
            if job["status"] != "queued":
                continue
            folder = self.jobs / jid
            work = folder / "work"
            work.mkdir(mode=0o700, exist_ok=True)
            self.running = jid

            def update(stage, folder=folder, job=job, **values):
                job.update(stage=stage, status="running", **values)
                write_record(folder, job)

            try:
                update("checking")
                self.task = asyncio.create_task(process(self.home, self.provider, work, self.inputs,
                                                        job["options"], update))
                result = await self.task
                if job["kind"] != "detect":
                    name = "result.mp4" if job["video"] else "result.png"
                    (work / name).replace(folder / name)
                finish(job, "completed", **result)
            except asyncio.CancelledError:
                if (worker := asyncio.current_task()) and worker.cancelling():
                    # A normal restart replays unfinished work with the same ID.
                    raise
                finish(job, "cancelled")
            except MediaError as exc:
                finish(job, "failed", error=str(exc))
            except TimeoutError:
                finish(job, "failed", error="timeout")
            except Exception:  # noqa: BLE001 - contain a failed job without logging private data
                finish(job, "failed", error="processing_failed")
            finally:
                self.running = self.task = None
                shutil.rmtree(work, ignore_errors=True)
            write_record(folder, job)
            self.sweep()


async def body(request, cap=32768):
    buf = bytearray()
    async for block in request.stream():
        require(len(buf) + len(block) <= cap, "upload_limit", 413)
        buf.extend(block)
    try:
        data = json.loads(buf)
    except (ValueError, UnicodeError, RecursionError):
        raise HTTPException(400, "invalid_json")
    require(isinstance(data, dict))
    require(data.get("consent") is True, "consent_required")
    require(data.get("model", MODEL) == MODEL, "invalid_model")
    return data


def seconds(value):
    require(type(value) in (int, float) and 0 <= value <= 300, "invalid_range")
    return value


def create_app(home, provider="cuda", limit=1080):
    key = (home / "api.key").read_text().strip()
    if len(key) < 32 or provider not in ("cuda", "cpu") or limit not in (1080, 2160):
        raise RuntimeError("Invalid HyperSwap configuration")
    queue = Queue(home, provider, limit)

    @asynccontextmanager
    async def lifespan(app):
        with (home / "worker.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            queue.restore()
            worker = asyncio.create_task(queue.worker())
            app.state.worker = worker
            try:
                yield
            finally:
                worker.cancel()
                with suppress(asyncio.CancelledError):
                    await worker

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.state.queue = queue
    if os.getenv("RUNPOD_POD_ID") and os.getenv("HYPERSWAP_PAIRING") == "1":
        from pod_pair import register_pairing
        register_pairing(app, 8001, "hyperswap", key, root=home.parent.parent)

    def owner(request):
        token = request.headers.get("authorization", "").encode()
        require(hmac.compare_digest(token, ("Bearer " + key).encode()), "invalid_key", 401)
        principal = request.headers.get("x-bridge-owner", "direct")
        require(re.fullmatch(r"[\w.-]{1,128}", principal))
        require(not app.state.worker.done(), "worker_unavailable", 503)
        return hmac.new(key.encode(), principal.encode(), hashlib.sha256).hexdigest()

    @app.get("/health")
    async def health():
        require(not app.state.worker.done(), "worker_unavailable", 503)
        return {"status": "ok", "model": MODEL, "busy": queue.running is not None, "inference_verified": False}

    @app.get("/v1/models")
    async def models(request: Request):
        owner(request)
        return {"object": "list", "data": [{"id": MODEL, "object": "model",
                "owned_by": "facefusion", "type": "face_swap"}]}

    @app.get("/v1/capabilities")
    async def capabilities(request: Request):
        owner(request)
        try:
            stats = await resources(home, provider)
        except MediaError:
            raise HTTPException(503, "gpu_unavailable")
        return {"protocol": "hyperswap.v1", "model": MODEL, "provider": provider,
                "features": ["detect", "image", "video", "enhance", "reference"],
                "resolutions": [480, 720, 1080] + ([2160] if limit == 2160 else []),
                "max_sources": 4, "image_limit": IMAGE_LIMIT, "video_limit": VIDEO_LIMIT,
                "chunk_size": CHUNK, "resources": stats, "concurrency": 1, "commercial": False}

    @app.post("/v1/uploads", status_code=201)
    async def upload(request: Request):
        who = owner(request)
        data = await body(request)
        require(data.get("type") in ("image", "video"))
        return {"id": queue.upload(who, data["type"] == "video", data.get("size"))}

    @app.put("/v1/uploads/{uid}")
    async def append(request: Request, uid: str, offset: int):
        data = read_record(queue.inputs, uid, owner(request))
        require(not data["ready"] and uid not in queue.writing, "upload_conflict", 409)
        require(request.headers.get("content-type") == "application/octet-stream")
        folder = queue.inputs / uid
        path = folder / "upload"
        require(offset == (path.stat().st_size if path.exists() else 0), "upload_conflict", 409)
        queue.writing.add(uid)
        try:
            count = 0
            with path.open("ab") as stream:
                try:
                    async for block in request.stream():
                        count += len(block)
                        require(count <= CHUNK and offset + count <= data["size"], "upload_limit", 413)
                        stream.write(block)
                    require(count > 0)
                except BaseException:
                    stream.truncate(offset)
                    raise
            data.update(updated=time.time(), ready=offset + count == data["size"])
            if data["ready"] and not data["video"]:
                await asyncio.to_thread(normalize_image, path, folder / "image.png")
                path.unlink()
            write_record(folder, data)
            return {"offset": offset + count, "ready": data["ready"]}
        except MediaError as exc:
            shutil.rmtree(folder, ignore_errors=True)
            raise HTTPException(422, str(exc))
        finally:
            queue.writing.discard(uid)

    @app.post("/v1/detect", status_code=202)
    async def detect(request: Request):
        who = owner(request)
        data = await body(request)
        sources, target = data.get("sources"), data.get("target")
        require(isinstance(sources, list) and 1 <= len(sources) <= 4 and target not in sources)
        require(all(isinstance(uid, str) for uid in sources) and len(set(sources)) == len(sources))
        video = read_record(queue.inputs, target, who)["video"]
        return queue.submit(who, {"kind": "detect", "video": video, "target": target, "sources": sources,
                                      "time": seconds(data.get("time", 0)), "limit": limit})

    async def legacy(who, data):
        # Backward compatible, single-person image JSON. It still uses the exclusive queue.
        ids = []
        jid = None
        try:
            for field in ("source_image", "target_image"):
                value = data.get(field)
                require(isinstance(value, str))
                raw = base64.b64decode(value.split(",")[-1], validate=True)
                uid = queue.upload(who, False, len(raw))
                ids.append(uid)
                folder = queue.inputs / uid
                await asyncio.to_thread(normalize_image, io.BytesIO(raw), folder / "image.png")
                write_record(folder, {"owner": who, "video": False, "ready": True, "updated": time.time()})
            job = queue.submit(who, {"kind": "legacy", "sources": ids[:1], "target": ids[1], "video": False,
                                         "enhance": False, "quality": "high", "time": 0, "frame": 0, "position": 0})
            jid = job["id"]
            while job["status"] not in TERMINAL:
                await asyncio.sleep(0.25)
                job = read_record(queue.jobs, jid, who)
            require(job["status"] == "completed", job.get("error", "cancelled"), 422)
            payload = (queue.jobs / jid / "result.png").read_bytes()
            return {"model": MODEL, "data": [{"b64_json": base64.b64encode(payload).decode()}], "ai_modified": True}
        except (ValueError, MediaError):
            raise HTTPException(400, "invalid_image")
        finally:
            if jid and (queue.jobs / jid).exists():
                queue.cancel(read_record(queue.jobs, jid, who))
                while queue.running == jid:
                    await asyncio.sleep(0.05)
                shutil.rmtree(queue.jobs / jid, ignore_errors=True)
            for uid in ids:
                shutil.rmtree(queue.inputs / uid, ignore_errors=True)

    def submit(who, data, video):
        detection = read_record(queue.jobs, data.get("detection"), who)
        require(detection["kind"] == "detect" and detection["video"] == video
                and detection["status"] == "completed", "invalid_detection")
        position = data.get("position")
        require(type(position) is int and 0 <= position < len(detection["faces"]), "choose_target")
        quality, enhance = data.get("quality", "normal"), data.get("enhance", False)
        require(quality in ("normal", "high") and isinstance(enhance, bool))
        opts = dict(detection["options"], kind="swap", quality=quality, enhance=enhance,
                    frame=detection["frame"], position=position)
        if video:
            resolution = data.get("resolution", 0)
            require(type(resolution) is int and resolution in (0, 480, 720, 1080, 2160) and resolution <= limit)
            opts.update(start=seconds(data.get("start", 0)), resolution=resolution,
                        end=seconds(data["end"]) if data.get("end") is not None else None)
            try:
                clip(detection["media"], opts)
            except MediaError as exc:
                raise HTTPException(400, str(exc))
        return queue.submit(who, opts)

    @app.post("/v1/images/face-swap")
    async def image(request: Request):
        who = owner(request)
        data = await body(request, 24 * MIB)
        if "source_image" in data:
            return await legacy(who, data)
        from fastapi.responses import JSONResponse
        return JSONResponse(submit(who, data, False), status_code=202)

    @app.post("/v1/videos/face-swap", status_code=202)
    async def video(request: Request):
        return submit(owner(request), await body(request), True)

    @app.get("/v1/jobs")
    async def listing(request: Request):
        who = owner(request)
        jobs = []
        for _, job in entries(queue.jobs):
            if job["owner"] == who and job["kind"] != "legacy":
                job.pop("faces", None)  # Only the owner of a specific detection needs face crops.
                jobs.append(public(job))
        return {"jobs": sorted(jobs, key=lambda j: -j["created"])}

    @app.get("/v1/jobs/{jid}")
    async def status(request: Request, jid: str):
        return public(read_record(queue.jobs, jid, owner(request)))

    @app.post("/v1/jobs/{jid}/cancel")
    async def cancel(request: Request, jid: str):
        return queue.cancel(read_record(queue.jobs, jid, owner(request)))

    @app.api_route("/v1/jobs/{jid}/result", methods=["GET", "HEAD"])
    async def result(request: Request, jid: str):
        job = read_record(queue.jobs, jid, owner(request))
        require(job["status"] == "completed" and job["kind"] == "swap", "not_ready", 409)
        name = "result.mp4" if job["video"] else "result.png"
        return FileResponse(queue.jobs / jid / name, headers={"Cache-Control": "private, no-store",
                            "X-Content-Type-Options": "nosniff", "X-AI-Modified": "AI Face Swap"})

    @app.delete("/v1/jobs/{jid}")
    async def remove(request: Request, jid: str):
        job = read_record(queue.jobs, jid, owner(request))
        require(job["status"] in TERMINAL, "busy", 409)
        shutil.rmtree(queue.jobs / jid)
        return {"deleted": True}

    @app.delete("/v1/uploads")
    async def clear(request: Request):
        who = owner(request)
        jobs = [(p, j) for p, j in entries(queue.jobs) if j["owner"] == who]
        inputs = [p for p, data in entries(queue.inputs) if data["owner"] == who]
        require(not any(j["status"] not in TERMINAL for _, j in jobs)
                and not any(p.name in queue.writing for p in inputs), "busy", 409)
        for folder, job in jobs:
            if job["kind"] == "detect":
                shutil.rmtree(folder)
        for folder in inputs:
            shutil.rmtree(folder)
        return {"deleted": True}

    return app


if "HYPERSWAP_HOME" in os.environ:
    root = Path(os.environ["HYPERSWAP_HOME"]).resolve()
    if __name__ == "__main__" and sys.argv[1:] == ["--cancel-pending"]:
        with (root / "worker.lock").open("a") as guard:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
            Queue(root, "cuda", 1080).restore(cancel=True)
    else:
        app = create_app(root, limit=2160 if os.getenv("HYPERSWAP_4K") == "1" else 1080)
