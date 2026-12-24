"""Durable image-job journal. Atomic files, SQLite FULL sync, scoped idempotency.

Inputs/results are private local files; no model weights or image arrays are kept
in the queue. A single Bridge process owns this journal (uvicorn workers=1).
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import time
import uuid
from dataclasses import asdict
from pathlib import Path

from errors import BridgeError
from params import ImageRequest
from PIL import Image

TERMINAL = frozenset({"completed", "failed", "cancelled"})
JOB_ID = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
KEY = re.compile(r"^[A-Za-z0-9._:-]{8,128}$")
OWNER = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


def principal(value: str | None) -> str:
    raw = value or "authenticated-direct-client"
    if not OWNER.fullmatch(raw):
        raise BridgeError(400, "invalid_owner", "X-Bridge-Owner ต้องเป็น opaque identifier ที่ถูกต้อง")
    return hashlib.sha256(raw.encode()).hexdigest()


def key_hash(key: str) -> str:
    if not KEY.fullmatch(key or ""):
        raise BridgeError(400, "invalid_idempotency_key", "Idempotency-Key ต้องยาว 8–128 ตัวอักษร (A-Z, a-z, 0-9, . : _ -)")
    return hashlib.sha256(key.encode()).hexdigest()


def request_data(req: ImageRequest) -> dict:
    value = asdict(req)
    if not req.benchmark_fresh:
        value.pop("benchmark_fresh")
    if req.performance_mode == "auto":
        value.pop("performance_mode")
    if not req.reserve_gib:
        value.pop("reserve_gib")
    if req.mali_mode == "auto":
        value.pop("mali_mode")
    if req.review:
        value.pop("review")
    if not req.mali:
        value.pop("mali")  # preserve fingerprints for existing clients
    if not req.mali_turn:
        value.pop("mali_turn")
    value["images"] = [hashlib.sha256(image).hexdigest() for image in req.images]
    value["mask"] = hashlib.sha256(req.mask).hexdigest() if req.mask else None
    return value


def fingerprint(req: ImageRequest) -> str:
    return hashlib.sha256(json.dumps(request_data(req), sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def atomic_bytes(path: Path, data: bytes) -> None:
    temporary = path.with_name(path.name + ".tmp")
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
        if os.name != "nt":
            fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    except OSError as exc:
        temporary.unlink(missing_ok=True)
        if exc.errno == 28:
            raise BridgeError(507, "disk_full", "พื้นที่จัดเก็บไม่พอสำหรับบันทึกงาน") from exc
        raise


class JobStore:
    def __init__(self, settings):
        self.s = settings
        self.root = Path(settings.job_dir).resolve()
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            self.root.chmod(0o700)
        except OSError:
            pass
        self.db = sqlite3.connect(self.root / "jobs.sqlite3", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("PRAGMA wal_autocheckpoint=100")
        self.db.execute("PRAGMA secure_delete=ON")
        self.db.execute("""CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, key_hash TEXT NOT NULL,
            fingerprint TEXT NOT NULL, record TEXT NOT NULL,
            created REAL NOT NULL, updated REAL NOT NULL, status TEXT NOT NULL,
            UNIQUE(owner,key_hash))""")
        self.db.execute("""CREATE TABLE IF NOT EXISTS tombstones (
            owner TEXT NOT NULL, key_hash TEXT NOT NULL, expires REAL NOT NULL,
            PRIMARY KEY(owner,key_hash))""")
        self.db.commit()
        for path in self.root.glob("jobs.sqlite3*"):
            try:
                path.chmod(0o600)
            except OSError:
                pass

    def close(self):
        self.db.close()

    def directory(self, job_id: str) -> Path:
        if not JOB_ID.fullmatch(job_id or ""):
            raise BridgeError(404, "image_job_not_found", "ไม่พบงานภาพนี้หรือหมดอายุแล้ว")
        path = self.root / job_id
        if path.is_symlink():
            raise BridgeError(404, "image_job_not_found", "ไม่พบงานภาพนี้หรือหมดอายุแล้ว")
        return path

    def get(self, job_id: str, owner: str | None = None) -> dict | None:
        if not JOB_ID.fullmatch(job_id or ""):
            return None
        row = self.db.execute("SELECT owner,record FROM jobs WHERE id=?", (job_id,)).fetchone()
        if row is None or (owner is not None and row["owner"] != owner):
            return None
        return json.loads(row["record"])

    def by_key(self, owner: str, key: str) -> dict | None:
        hashed = key_hash(key)
        row = self.db.execute("SELECT record FROM jobs WHERE owner=? AND key_hash=?", (owner, hashed)).fetchone()
        if row:
            return json.loads(row["record"])
        old = self.db.execute("SELECT expires FROM tombstones WHERE owner=? AND key_hash=?", (owner, hashed)).fetchone()
        if old and old["expires"] > time.time():
            raise BridgeError(410, "image_job_expired", "ผลลัพธ์งานนี้หมดอายุแล้ว; ใช้ Idempotency-Key ใหม่เมื่อต้องการสร้างภาพใหม่")
        return None

    def records(self) -> list[dict]:
        return [json.loads(row[0]) for row in self.db.execute("SELECT record FROM jobs ORDER BY created,id")]

    def usage(self) -> int:
        return sum(path.stat().st_size for path in self.root.rglob("*") if path.is_file() and not path.is_symlink())

    def check_space(self, extra_bytes: int = 0, *, include_reservations: bool = False) -> None:
        reserved = 0
        if include_reservations:
            for record in self.records():
                if record["status"] not in TERMINAL:
                    outputs = sum((self.result_path(record, i).stat().st_size if self.result_path(record, i) else 0)
                                  for i in range(len(record.get("outputs") or [])))
                    reserved += max(0, record.get("reserved_bytes", 0) - outputs)
        if self.usage() + reserved + extra_bytes > self.s.job_storage_max_bytes:
            raise BridgeError(507, "job_storage_full", "พื้นที่เก็บงานถึงขีดจำกัด; รอหมดอายุผลลัพธ์หรือเพิ่มโควตาพื้นที่")
        if shutil.disk_usage(self.root).free < self.s.job_disk_reserve_bytes + reserved + extra_bytes:
            raise BridgeError(507, "disk_full", "SSD เหลือไม่พอรวมพื้นที่สำรอง; เพิ่มพื้นที่ก่อนรับงานใหม่")

    def create(self, owner: str, key: str, req: ImageRequest, digest: str, *, model_snapshot=None) -> dict:
        self.cleanup()
        if self.db.execute("SELECT COUNT(*) FROM jobs").fetchone()[0] >= self.s.job_max_records:
            raise BridgeError(429, "job_storage_full", "จำนวนงานที่จัดเก็บถึงขีดจำกัด", {"Retry-After": "60"})
        # Reserve a bounded worst-case PNG result before accepting the job.
        if self.db.execute("SELECT COUNT(*) FROM tombstones").fetchone()[0] >= self.s.job_max_records * 31:
            raise BridgeError(429, "idempotency_storage_full", "พื้นที่เก็บประวัติ idempotency ถึงขีดจำกัด; รอหมดอายุหรือเพิ่มโควตา")
        input_size = sum(map(len, req.images)) + len(req.mask or b"")
        output_pixels = self.s.max_pixels
        if req.mask and req.images:
            # Inpainting is composited at the original upload size, which may
            # exceed generation dimensions. Reserve the larger actual output.
            with Image.open(io.BytesIO(req.images[0])) as original:
                output_pixels = max(output_pixels, original.width * original.height)
        reserve = req.n * min(64 * 1024 ** 2, output_pixels * 8 + 1024 ** 2)
        self.check_space(input_size + reserve, include_reservations=True)
        job_id = str(uuid.uuid4())
        now = time.time()
        record = {"id": job_id, "status": "queued", "stage": "queued", "progress": None,
                  "created_at": now, "updated_at": now, "started_at": None, "completed_at": None,
                  "owner": owner, "fingerprint": digest, "request": request_data(req),
                  "model": req.model, "model_snapshot": model_snapshot, "prompt_id": None, "submission_client_id": None,
                  "submission_started": False, "image_index": 0, "outputs": [], "attempt": 0,
                  "cancel_requested": False, "error": None, "reserved_bytes": reserve, "metrics": {
                      "image_count": req.n, "completed_images": 0, "model_load_seconds": None,
                      "offload_count": None, "peak_vram_bytes": None, "peak_ram_bytes": None,
                      "oom_retries": 0, "per_image_seconds": []}}
        directory = self.directory(job_id)
        directory.mkdir(mode=0o700)
        try:
            for i, data in enumerate(req.images):
                atomic_bytes(directory / f"input_{i}.bin", data)
            if req.mask:
                atomic_bytes(directory / "mask.bin", req.mask)
            self.db.execute("INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)",
                            (job_id, owner, key_hash(key), digest, json.dumps(record, ensure_ascii=False), now, now, "queued"))
            self.db.commit()
        except BaseException:
            self.db.rollback()
            shutil.rmtree(directory, ignore_errors=True)
            raise
        return record

    def update(self, job_id: str, **changes) -> dict:
        record = self.get(job_id)
        if record is None:
            raise BridgeError(404, "image_job_not_found", "ไม่พบงานภาพนี้")
        record.update(changes, updated_at=time.time())
        self.db.execute("UPDATE jobs SET record=?, updated=?, status=? WHERE id=?",
                        (json.dumps(record, ensure_ascii=False), record["updated_at"], record["status"], job_id))
        self.db.commit()
        return record

    def request(self, job_id: str) -> ImageRequest:
        record = self.get(job_id)
        values = dict(record["request"])
        directory = self.directory(job_id)
        values["images"] = [(directory / f"input_{i}.bin").read_bytes() for i in range(len(values["images"]))]
        values["mask"] = (directory / "mask.bin").read_bytes() if values.get("mask") else None
        return ImageRequest(**values)

    def save_output(self, job_id: str, index: int, image: bytes) -> str:
        self.check_space(len(image))
        name = f"result_{index}.png"
        atomic_bytes(self.directory(job_id) / name, image)
        return name

    def result_path(self, record: dict, index: int) -> Path | None:
        outputs = record.get("outputs") or []
        if not 0 <= index < len(outputs) or outputs[index] != f"result_{index}.png":
            return None
        path = self.directory(record["id"]) / outputs[index]
        return path if path.is_file() and not path.is_symlink() else None

    def remove_inputs(self, job_id: str):
        directory = self.directory(job_id)
        for path in [*directory.glob("input_*.bin"), directory / "mask.bin"]:
            path.unlink(missing_ok=True)
        row = self.get(job_id)
        if row and row["status"] in TERMINAL:
            self.update(job_id, request=None, workflow=None)

    def cleanup(self):
        now = time.time()
        for row in self.db.execute("SELECT id,owner,key_hash,updated FROM jobs WHERE status IN ('completed','failed','cancelled')").fetchall():
            if now - row["updated"] < self.s.job_retention_seconds:
                continue
            # Tombstone is committed before deleting results. A lost POST can never
            # silently become another billed execution during key retention.
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO tombstones VALUES (?,?,?)",
                                (row["owner"], row["key_hash"], now + self.s.job_key_retention_seconds))
                self.db.execute("DELETE FROM jobs WHERE id=?", (row["id"],))
            shutil.rmtree(self.directory(row["id"]), ignore_errors=True)
        with self.db:
            self.db.execute("DELETE FROM tombstones WHERE expires<?", (now,))
        # A crash before DB commit may leave only files; never touch known jobs.
        known = {row[0] for row in self.db.execute("SELECT id FROM jobs")}
        for path in self.root.iterdir():
            if path.is_dir() and not path.is_symlink() and JOB_ID.fullmatch(path.name) and path.name not in known:
                shutil.rmtree(path, ignore_errors=True)
