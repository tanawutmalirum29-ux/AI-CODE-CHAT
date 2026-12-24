"""Temporary authenticated Runpod HTTP endpoint for an opt-in foreground worker."""
import asyncio
import contextlib
import errno
import hmac
import json
import os
import re
import secrets
import socket
import sys
import threading
import time
from pathlib import Path

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

sys.path.append(str(Path(__file__).resolve().parent / "bridge"))
from gpu_control import pod_job
import pod_ports
import port_cleanup
from bridge.pod_pair import Pairing, installation, register_redemption

# Studio's browser endpoints validate their own single-use tickets and origins.
# Never inject a local Bearer credential into a browser ticket request.
TICKET = re.compile(r"images/(?:progress|direct(?:/progress|/content/[0-3])?)")
MEDIA = re.compile(r"(?:capabilities|diagnostics|moderation|images/(?:generations|edits|direct/(?:grant|claim)"
                   r"|jobs(?:/[a-zA-Z0-9_-]+){0,3})|videos(?:/[a-zA-Z0-9_-]+){0,2})")
REQUEST_HEADERS = ("x-fictional-adult-only", "x-mali-mode", "x-mali-review", "content-type", "idempotency-key", "x-bridge-owner", "x-studio-progress-origin", "origin", "range")
RESPONSE_HEADERS = ("content-type", "access-control-allow-origin", "vary", "content-range", "retry-after",
                    "content-disposition", "accept-ranges", "location")


def role_for(profile):
    if profile == "duo":
        return "combo"
    if profile == "hyperswap":
        return profile
    return "studio" if profile in ("image", "video", "sulphur") else "chat"


async def text_body(request, model):
    """Coder uses raw llama.cpp locally. Accept only text completions."""
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 4*1024*1024:
            raise HTTPException(413)
        data.extend(chunk)
    try:
        obj = json.loads(data)
    except (ValueError, RecursionError):
        raise HTTPException(400) from None
    if (not isinstance(obj, dict) or obj.get("model") != model or not isinstance(obj.get("messages"), list)
            or not obj["messages"] or any(not isinstance(m, dict) or m.get("role") not in ("system","user","assistant")
                                         or not isinstance(m.get("content"), str) for m in obj["messages"])):
        raise HTTPException(400, "Text messages only")
    result = {k: obj[k] for k in ("model","stream","max_tokens","max_completion_tokens","temperature",
                                  "top_p","stop","frequency_penalty","presence_penalty") if k in obj}
    result["messages"] = [{"role": m["role"], "content": m["content"]} for m in obj["messages"]]
    return json.dumps(result).encode()


def gateway(api, pair, key, challenge, proof):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
    raw = api.profile.startswith("coder")
    media = pair.role in ("studio", "combo")
    base = f"http://127.0.0.1:{api.port}/v1/"
    bearer = ("Bearer " + key).encode()

    @app.get(challenge)
    async def probe():
        return JSONResponse(proof, headers={"Cache-Control": "no-store"})

    @app.get("/health")
    async def health():
        result = {**installation(), "status": "ok", "service": "studio" if media else "chat"}
        if media:
            try:
                async with httpx.AsyncClient(trust_env=False, timeout=5) as client:
                    local = await client.get(f"http://127.0.0.1:{api.port}/health")
                    result["comfyui"] = local.is_success and local.json().get("comfyui") is True
            except (httpx.HTTPError, ValueError, AttributeError):
                result["comfyui"] = False
        return result

    register_redemption(app, pair, key)

    @app.api_route("/v1/{path:path}", methods=["GET","POST","DELETE"])
    async def forward(path: str, request: Request):
        ticket = media and request.method == "POST" and TICKET.fullmatch(path)
        if not ticket and not hmac.compare_digest(request.headers.get("authorization","").encode(), bearer):
            raise HTTPException(401, "Invalid API key")
        if request.method == "GET" and path == "models":
            try:
                rows = await asyncio.to_thread(api.check)
            except Exception:
                raise HTTPException(503, "Model unavailable") from None
            if raw:
                rows = [{"id": api.model, "object": "model", "type": "chat", "owned_by": "llama.cpp"}]
            return JSONResponse({"object": "list", "data": rows}, headers={"Cache-Control": "no-store"})
        chat = request.method == "POST" and path == "chat/completions" and pair.role in ("chat","combo")
        if not raw and pair.role in ("chat", "combo"):
            chat = chat or (request.method == "POST" and path == "chat/jobs") or (
                request.method in ("GET", "DELETE") and re.fullmatch(r"chat/jobs/[0-9a-f-]{36}(?:/events/[0-9]{1,6})?", path))
        if not raw and request.method == "GET" and path == "diagnostics":
            chat = True
        swap = request.method == "POST" and path == "images/face-swap" and pair.role == "hyperswap"
        if not (chat or swap or ticket or media and MEDIA.fullmatch(path)):
            raise HTTPException(404)
        headers = {h: request.headers[h] for h in REQUEST_HEADERS if h in request.headers}
        if not ticket:
            headers["authorization"] = "Bearer " + api.key
        body = None
        if request.method == "POST":
            if raw:
                body = await text_body(request, api.model)
                headers["content-type"] = "application/json"
            else:
                # The authenticated local API enforces each endpoint's upload limit.
                body = request.stream()
        lease = contextlib.ExitStack()
        if raw:
            lease.enter_context(pod_job())
        client = httpx.AsyncClient(timeout=httpx.Timeout(1800, connect=5), trust_env=False, follow_redirects=False)
        try:
            live = "?live=1" if path == "diagnostics" and request.query_params.get("live") == "1" else ""
            req = client.build_request(request.method, base + path + live, headers=headers, content=body)
            reply = await client.send(req, stream=True)
        except BaseException as exc:
            lease.close()
            await client.aclose()
            if isinstance(exc, httpx.HTTPError):
                raise HTTPException(502, "Local API unavailable") from None
            raise
        async def chunks():
            try:
                async for chunk in reply.aiter_bytes():
                    yield chunk
            finally:
                try:
                    await reply.aclose()
                    await client.aclose()
                finally:
                    lease.close()
        response_headers = {h: reply.headers[h] for h in RESPONSE_HEADERS if h in reply.headers}
        response_headers["cache-control"] = "no-store"
        return StreamingResponse(chunks(), status_code=reply.status_code, headers=response_headers)

    return app


@contextlib.contextmanager
def listener(api, root, pod, port):
    # Keep the successfully bound socket through verification and QR issuance.
    # Only a local bind collision can trigger takeover, never a failed proxy probe.
    with port_cleanup.acquire(port, lambda: socket.create_server(("0.0.0.0", port))) as sock:
        pair = Pairing(pod, port, role_for(api.profile), root=root)
        key = secrets.token_urlsafe(36)
        challenge, proof = "/aicc-check/" + secrets.token_hex(16), secrets.token_hex(24)
        config = uvicorn.Config(gateway(api, pair, key, challenge, proof), access_log=False, log_level="critical",
                                proxy_headers=False, ws="none", timeout_graceful_shutdown=2, limit_concurrency=64)
        server = uvicorn.Server(config)
        worker = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        pair.revoke()
        worker.start()
        try:
            deadline = time.monotonic() + 5
            while not server.started:
                if not worker.is_alive() or time.monotonic() > deadline:
                    raise RuntimeError("gateway unavailable")
                time.sleep(.02)
            host = f"{pod}-{port}.proxy.runpod.net"
            # Verify the real route before sending even the temporary backup key.
            if json.loads(pod_ports.request(host, challenge)) != proof:
                raise RuntimeError("wrong proxy")
            try:
                pod_ports.request(host, "/v1/models")
            except RuntimeError as exc:
                if str(exc) != "HTTP 401":
                    raise
            else:
                raise RuntimeError("unauthenticated proxy")
            models = json.loads(pod_ports.request(host, "/v1/models", key))
            if not api.expected.issubset({row["id"] for row in models["data"]}):
                raise RuntimeError("missing model")
            print("ตรวจพอร์ตสำรองและรายการโมเดลผ่านแล้ว เก็บ QR และ API Key ไว้ส่วนตัว", flush=True)
            print(f"URL     https://{host}/v1\nAPI Key {key}", flush=True)
            try:
                pair.issue(terminal=True)
            except Exception:
                print("สร้าง QR ไม่สำเร็จ ใช้ URL และ API Key ด้านบนได้", file=sys.stderr, flush=True)
            yield server
        finally:
            server.should_exit = True
            worker.join(timeout=4)
            pair.revoke()


@contextlib.contextmanager
def backup(api, root):
    pod = os.environ["RUNPOD_POD_ID"]
    # Do not put a claim token on shared storage by default.
    if "AICC_WORKSPACE_QR" not in os.environ:
        from global_volume import mounts
        if Path("/workspace") in mounts():
            os.environ["AICC_WORKSPACE_QR"] = "0"
    with contextlib.ExitStack() as stack:
        active = None
        for raw in dict.fromkeys(os.environ.get("AICC_BACKUP_PORTS", "").split(",")):
            try:
                port = pod_ports.port_number(raw)
                if port in (22, 8888, api.port):
                    continue
                active = stack.enter_context(listener(api, root, pod, port))
                break
            except Exception as exc:
                # Include only validated port numbers and a bounded reason.
                label = raw if re.fullmatch(r"[0-9]{1,5}", raw) else "?"
                reason = "พอร์ตไม่ว่าง" if getattr(exc, "errno", None) == errno.EADDRINUSE else type(exc).__name__
                if isinstance(exc, port_cleanup.ProtectedListener):
                    reason = "สงวนไว้ให้ระบบจัดการ Pod"
                elif isinstance(exc, PermissionError):
                    reason = "ไม่มีสิทธิ์เปิดหรือคืนพอร์ต"
                elif isinstance(exc, RuntimeError) and str(exc).startswith(f"พอร์ต {label} "):
                    reason = str(exc)
                if isinstance(exc, RuntimeError) and re.fullmatch(r"HTTP [0-9]{3}", str(exc)):
                    reason = str(exc)
                print(f"ตรวจพอร์ตสำรอง HTTP {label} ไม่ผ่าน ({reason})", file=sys.stderr, flush=True)
        if not active:
            print("QR และ URL สำรองยังไม่พร้อม ตรวจ Connect → HTTP services เช่น 8001 หรือ AICC_PORT"
                  " จะลองเชื่อมเว็บอัตโนมัติต่อ", file=sys.stderr, flush=True)
            if api.profile == "image":
                print(f"ถ้าพู่กันแชร์อยู่แล้ว เปิด Terminal ใหม่แล้วรัน AICC_LOCAL_ROOT={root} bash {root}/runpod/source/runpod/reopen-image.sh"
                      " เพื่อคืนพอร์ตและออก QR โดยใช้โมเดลเดิม", file=sys.stderr, flush=True)
        yield active
