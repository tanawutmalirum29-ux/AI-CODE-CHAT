"""Expose only authenticated OpenAI model listing and streaming chat for local Ollama."""
import hmac
import json
import secrets
import sys
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from pod_pair import register_pairing, installation


def output_budget(context, prompt_tokens, requested=None):
    """Keep a small guard for template/special-token accounting."""
    available = context - prompt_tokens - 16
    if available < 1:
        raise HTTPException(400, f"request ({prompt_tokens} tokens) exceeds the available context size ({context} tokens), including output reserve")
    if requested is None:
        return available
    if type(requested) is not int or requested < 1:
        raise HTTPException(400, "max_tokens must be a positive integer")
    return min(requested, available)


async def qwen_context(client, base):
    response = await client.get(base + "/props")
    response.raise_for_status()
    context = response.json()["default_generation_settings"]["n_ctx"]
    if type(context) is not int or context < 4096:
        raise ValueError("Invalid runtime context")
    return context


async def qwen_output_budget(client, base, body):
    context = await qwen_context(client, base)
    formatted = await client.post(base + "/apply-template", json={
        k: body[k] for k in ("messages", "chat_template_kwargs") if k in body
    })
    formatted.raise_for_status()
    tokens = await client.post(base + "/tokenize", json={
        "content": formatted.json()["prompt"], "add_special": True, "parse_special": True
    })
    tokens.raise_for_status()
    return output_budget(context, len(tokens.json()["tokens"]),
                         body.get("max_tokens", body.get("max_completion_tokens")))


def create_app(port, upstream, model, key):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    register_pairing(app, port, "chat", key)

    def auth(request):
        if not hmac.compare_digest(request.headers.get("authorization", "").encode(),
                                   ("Bearer " + key).encode()):
            raise HTTPException(401, "Invalid API key")

    @app.get("/health")
    async def health():
        return {**installation(), "status": "ok", "service": "chat"}

    @app.get("/v1/models")
    async def models(request: Request):
        auth(request)
        async with httpx.AsyncClient(timeout=10, trust_env=False) as client:
            result = await client.get(f"http://127.0.0.1:{upstream}/v1/models")
            result.raise_for_status()
            available = {m.get("id") for m in result.json()["data"]}
            context = await qwen_context(client, f"http://127.0.0.1:{upstream}") if model == "qwen4-prompt" else None
        if model not in available and model + ":latest" not in available:
            raise HTTPException(503, "Model unavailable")
        return {"object": "list", "data": [{"id": model, "type": "chat", "object": "model",
                "vision": model == "wut-friend", "owned_by": "llama.cpp" if model == "qwen4-prompt" else "ollama",
                **({"context_length": context} if context is not None else {})}]}

    @app.post("/v1/chat/completions")
    async def chat(request: Request):
        auth(request)
        data = bytearray()
        async for chunk in request.stream():
            if len(data) + len(chunk) > 24 * 1024 * 1024:
                raise HTTPException(413, "Payload too large")
            data.extend(chunk)
        try:
            body = json.loads(data)
        except (ValueError, UnicodeError):
            raise HTTPException(400, "Bad JSON")
        if not isinstance(body, dict) or body.get("model") != model or not isinstance(body.get("messages"), list):
            raise HTTPException(400, "Invalid model or messages")
        if model == "wut-friend" and not body.get("tools"):
            body.setdefault("reasoning_effort", "none")
        for msg in body["messages"]:
            if not isinstance(msg, dict):
                raise HTTPException(400, "Bad message")
            if isinstance(msg.get("content"), list):
                for part in msg["content"]:
                    if not isinstance(part, dict) or part.get("type") not in ("text", "image_url"):
                        raise HTTPException(400, "Invalid content")
                    image = part.get("image_url")
                    if part["type"] == "image_url" and not (
                            isinstance(image, dict) and str(image.get("url", "")).startswith("data:image/")):
                        raise HTTPException(400, "Inline images only")
        if model == "qwen4-prompt":
            if body.get("tools") or any(isinstance(m.get("content"), list) and any(p.get("type") == "image_url" for p in m["content"]) for m in body["messages"]):
                raise HTTPException(400, "Qwen4 Prompt supports text only")
            instruction = ("You write image-generation prompts from the user\u0027s description. "
                           "Preserve the requested subject, setting and details. Return only the ready-to-copy "
                           "prompt in English unless the user requests another language. "
                           "Do not claim to generate images or add unrelated commentary.")
            messages = body["messages"]
            if messages and messages[0].get("role") == "system" and isinstance(messages[0].get("content"), str):
                messages[0]["content"] += "\n" + instruction
            else:
                messages.insert(0, {"role": "system", "content": instruction})
            body.setdefault("temperature", 0.4)
        client = httpx.AsyncClient(timeout=600, trust_env=False)
        try:
            if model == "qwen4-prompt":
                try:
                    body["max_tokens"] = await qwen_output_budget(client, f"http://127.0.0.1:{upstream}", body)
                    body.pop("max_completion_tokens", None)
                except (httpx.HTTPError, KeyError, ValueError, TypeError):
                    raise HTTPException(503, "Cannot determine Qwen4 runtime context or tokenize prompt")
            req = client.build_request("POST", f"http://127.0.0.1:{upstream}/v1/chat/completions", json=body)
            reply = await client.send(req, stream=True)
        except BaseException:
            await client.aclose()
            raise

        async def chunks():
            try:
                async for chunk in reply.aiter_bytes():
                    yield chunk
            finally:
                await reply.aclose()
                await client.aclose()
        return StreamingResponse(chunks(), status_code=reply.status_code,
                                 media_type="text/event-stream" if body.get("stream") else "application/json")

    return app


if __name__ == "__main__":
    import uvicorn
    path = Path(__file__).parent / "api.key"
    if path.is_symlink():
        raise SystemExit("Unexpected key path")
    if not path.exists():
        with path.open("x") as stream:
            stream.write("sk-" + secrets.token_urlsafe(36))
    path.chmod(0o600)
    port, upstream = int(sys.argv[1]), int(sys.argv[2])
    uvicorn.run(create_app(port, upstream, sys.argv[3], path.read_text().strip()),
                host="0.0.0.0", port=port, access_log=False)
