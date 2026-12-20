"""One-use Studio grants. No bearer keys, prompts, or media in the ticket store."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import secrets
import time
from dataclasses import dataclass

from fastapi import Request
from fastapi.responses import FileResponse, JSONResponse

from errors import BridgeError
from job_store import key_hash
from params import parse_request

ORIGIN = re.compile(r"https://[a-zA-Z0-9.-]{1,253}(:[0-9]{1,5})?")
TICKET_BYTES = 43
MAX_MEDIA = 32 * 1024 * 1024
MAX_COMMAND = 256 * 1024


def cors(origin):
    return {"Cache-Control": "no-store", "Access-Control-Allow-Origin": origin, "Vary": "Origin"}


@dataclass(frozen=True)
class Grant:
    expires: float
    origin: str
    owner: str
    key: str
    parts: tuple = ()


class Grants:
    def __init__(self, lifetime):
        self.lifetime = lifetime
        self.rows = {}

    def issue(self, origin, owner, key, parts=()):
        now = time.monotonic()
        while self.rows:
            first = next(iter(self.rows))
            if self.rows[first].expires > now and len(self.rows) < 512:
                break
            del self.rows[first]
        ticket = secrets.token_urlsafe(32)
        self.rows[ticket] = Grant(now + self.lifetime, origin, owner, key, parts)
        return ticket

    def check(self, ticket, request):
        row = self.rows.get(ticket)
        if not row or row.expires <= time.monotonic() or row.origin != request.headers.get("origin"):
            raise BridgeError(403, "invalid_ticket", "สิทธิ์ชั่วคราวไม่ถูกต้องหรือหมดอายุแล้ว")
        return row

    def revoke(self, owner, key):
        for token, grant in list(self.rows.items()):
            if grant.owner == owner and grant.key == key:
                del self.rows[token]


def register_direct_images(app, settings, jobs, job_owner, read_capped):
    submit, watches, results = Grants(90), Grants(600), Grants(60)
    claim_lock = asyncio.Lock()

    @app.post("/v1/images/direct/grant")
    async def grant(request: Request):
        owner = job_owner(request)
        key = request.headers.get("idempotency-key", "")
        key_hash(key)
        origin = request.headers.get("x-studio-progress-origin", "")
        try:
            manifest = json.loads(await read_capped(request, 2048))
            # Command, optional reference, optional mask. Sizes and digests are
            # supplied by the authenticated server, never by the browser.
            if not ORIGIN.fullmatch(origin) or not isinstance(manifest, list) or not 1 <= len(manifest) <= 3:
                raise ValueError
            parts = []
            for i, part in enumerate(manifest):
                size, digest = part["size"], part["sha256"]
                limit = settings.max_upload_bytes if i else MAX_COMMAND
                if type(size) is not int or not 0 < size <= limit or not re.fullmatch("[0-9a-f]{64}", digest):
                    raise ValueError
                parts.append((size, digest))
            if sum(size for size, _ in parts[1:]) > MAX_MEDIA:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            raise BridgeError(400, "invalid_manifest", "ข้อมูลกำกับคำขอไม่ถูกต้อง")
        submit.revoke(owner, key)
        ticket = submit.issue(origin, owner, key, tuple(parts))
        return JSONResponse({"ticket": ticket}, headers={"Cache-Control": "no-store"})

    @app.post("/v1/images/direct/claim")
    async def claim(request: Request):
        # On a lost response the server must either recover the existing job
        # or take over submission. A late upload cannot race a cancellation.
        owner = job_owner(request)
        key = request.headers.get("idempotency-key", "")
        key_hash(key)
        async with claim_lock:
            submit.revoke(owner, key)
            record = jobs.store.by_key(owner, key)
            return JSONResponse({"job": jobs.public(record) if record else None}, headers={"Cache-Control": "no-store"})

    @app.post("/v1/images/direct")
    async def dispatch(request: Request):
        # Unlabelled Blob: 43 ASCII ticket bytes followed by the exact binary
        # parts in the manifest. Authenticate before buffering any large body.
        data = bytearray()
        grant = None
        limit = TICKET_BYTES + MAX_COMMAND + MAX_MEDIA
        async for chunk in request.stream():
            if len(data) + len(chunk) > limit:
                raise BridgeError(413, "request_too_large", "คำขอมีขนาดใหญ่เกินกำหนด")
            data.extend(chunk)
            if grant is None and len(data) >= TICKET_BYTES:
                ticket = data[:TICKET_BYTES].decode("ascii", errors="replace")
                grant = submit.check(ticket, request)
                limit = TICKET_BYTES + sum(size for size, _ in grant.parts)
        if not grant or len(data) != limit:
            raise BridgeError(400, "size_mismatch", "ขนาดคำขอไม่ถูกต้อง")
        offset, payload = TICKET_BYTES, []
        for size, digest in grant.parts:
            part = bytes(memoryview(data)[offset:offset + size])
            if hashlib.sha256(part).hexdigest() != digest:
                raise BridgeError(400, "digest_mismatch", "คำสั่งหรือภาพไม่ตรงกับงานที่บันทึกไว้")
            payload.append(part)
            offset += size
        del data
        try:
            fields = json.loads(payload[0])
            if not isinstance(fields, dict):
                raise ValueError
        except ValueError:
            raise BridgeError(400, "invalid_json", "ข้อมูลคำขอไม่ถูกต้อง")
        req = parse_request(fields, settings)
        req.images = payload[1:2]
        if len(payload) == 3:
            req.mask = payload[2]
        async with claim_lock:
            submit.check(ticket, request)
            del submit.rows[ticket]
            job = await jobs.submit(req, grant.owner, grant.key)
        monitor = watches.issue(grant.origin, grant.owner, job["id"])
        return JSONResponse({"ticket": monitor}, status_code=202, headers=cors(grant.origin))

    @app.post("/v1/images/direct/progress")
    async def progress(request: Request):
        ticket = (await read_capped(request, 64)).decode("ascii", errors="replace")
        grant = watches.check(ticket, request)
        job = jobs.get(grant.key, grant.owner)
        view = {key: job[key] for key in ("status", "stage", "progress")}
        if job["status"] in {"completed", "failed", "cancelled"}:
            del watches.rows[ticket]
            if job["status"] == "completed":
                view["content_ticket"] = results.issue(grant.origin, grant.owner, grant.key)
                view["image_count"] = job["image_count"]
        return JSONResponse(view, headers=cors(grant.origin))

    @app.post("/v1/images/direct/content/{index}")
    async def content(index: int, request: Request):
        ticket = (await read_capped(request, 64)).decode("ascii", errors="replace")
        grant = results.check(ticket, request)
        if not 0 <= index < 4:
            raise BridgeError(404, "image_result_missing", "ไม่พบภาพผลลัพธ์")
        path = jobs.result_path(grant.key, grant.owner, index)
        return FileResponse(path, media_type="image/png", headers=cors(grant.origin))
