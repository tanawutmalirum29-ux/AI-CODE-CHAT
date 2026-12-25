"""Private, key-authenticated Coder inference; not a worker or command runner."""
import hmac
import json
import os
from pathlib import Path
import sys

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse

from bridge.pod_pair import Pairing, installation, register_redemption


def create_app(port, upstream, model, key, *, root, pod):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    pair = Pairing(pod, port, "chat", root=root)
    register_redemption(app, pair, key)
    base = f"http://127.0.0.1:{upstream}/v1"
    headers = {"Authorization": "Bearer " + key}

    def auth(request):
        if not hmac.compare_digest(request.headers.get("authorization", "").encode(),
                                   headers["Authorization"].encode()):
            raise HTTPException(401, "Invalid API key")

    @app.get("/health")
    async def health():
        return {**installation(), "status": "ok", "service": "chat"}

    @app.get("/v1/models")
    async def models(request: Request):
        auth(request)
        async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
            response = await client.get(base + "/models", headers=headers)
            if not response.is_success:
                raise HTTPException(503, "Model unavailable")
            rows = response.json()["data"]
        row = next((r for r in rows if r.get("id") == model), None)
        if row is None:
            raise HTTPException(503, "Model unavailable")
        return {"object": "list", "data": [{**row, "type": "chat", "kind": "chat"}]}

    @app.post("/v1/chat/completions")
    async def completions(request: Request):
        auth(request)
        data = bytearray()
        async for chunk in request.stream():
            if len(data) + len(chunk) > 16 * 1024 * 1024:
                raise HTTPException(413)
            data.extend(chunk)
        try:
            body = json.loads(data)
        except (ValueError, RecursionError):
            raise HTTPException(400, "Invalid JSON") from None
        if not isinstance(body, dict) or body.get("model") != model or not isinstance(body.get("messages"), list):
            raise HTTPException(400, "Invalid model or messages")
        # Only the inference endpoint is exposed, including ordinary OpenAI tool-call messages.
        client = httpx.AsyncClient(timeout=httpx.Timeout(1800, connect=5), trust_env=False)
        try:
            reply = await client.send(client.build_request("POST", base + "/chat/completions",
                headers=headers, json=body), stream=True)
        except BaseException:
            await client.aclose()
            raise

        async def stream():
            try:
                async for chunk in reply.aiter_bytes():
                    yield chunk
            finally:
                await reply.aclose()
                await client.aclose()

        return StreamingResponse(stream(), status_code=reply.status_code,
                                 media_type=reply.headers.get("content-type", "application/json"))

    return app


if __name__ == "__main__":
    import uvicorn
    root = Path(os.environ["AICC_LOCAL_ROOT"])
    port, upstream = map(int, sys.argv[1:3])
    key = (root / "coder/local.key").read_text().strip()
    uvicorn.run(create_app(port, upstream, sys.argv[3], key, root=root, pod=os.environ["RUNPOD_POD_ID"]),
                host="0.0.0.0", port=port, access_log=False)
