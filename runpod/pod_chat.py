"""Expose only authenticated OpenAI model listing and streaming chat for local Ollama."""
import asyncio
import os
import hmac
import json
import secrets
import sys
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from chat_runtime import validate_media, ollama_runtime, budget_ollama, estimate_prompt, gpu_memory
from pod_pair import register_pairing, installation


MALI_INSTRUCTION = (
    "คุณคือมะลิ (Mali) ผู้ช่วยสนทนา วิเคราะห์ภาพ และเขียนพรอมป์ของ AI Code Chat "
    "หากถามชื่อ ให้ตอบว่าชื่อมะลิ แม้ในประวัติจะใช้ชื่ออื่น บอกว่าใช้ Qwen4 เมื่อถูกถามถึงโมเดล "
    "Answer ordinary questions and conversation directly in the user's language. "
    "For image-prompt requests or a standalone scene description, write a ready-to-copy image-generation prompt. "
    "Preserve the requested subject, setting and details. Return only the prompt in English unless the user "
    "requests another language or format. When asked to analyze an image, answer the question using visible details. "
    "Do not claim to have generated an image."
)


def apply_mali_prompt(messages):
    # Qwen expects one initial system message. Keep project instructions, history and inline media.
    if not messages or messages[0].get("role") != "system":
        messages.insert(0, {"role": "system", "content": MALI_INSTRUCTION})
        return
    content = messages[0].get("content")
    if isinstance(content, list):
        content.append({"type": "text", "text": MALI_INSTRUCTION})
    elif isinstance(content, str):
        messages[0]["content"] = content + "\n\n" + MALI_INSTRUCTION
    else:
        raise HTTPException(400, "Invalid system message")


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
    if type(context) is not int or context < 1:
        raise ValueError("Invalid runtime context")
    return context


async def qwen_output_budget(client, base, body):
    context = await qwen_context(client, base)
    formatted = await client.post(base + "/apply-template", json={
        k: body[k] for k in ("messages", "tools", "tool_choice", "chat_template_kwargs") if k in body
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
    base = f"http://127.0.0.1:{upstream}"
    configured = int(os.environ.get("OLLAMA_CONTEXT_LENGTH") or 0)
    llama = os.environ.get("AICC_CHAT_RUNTIME", "llama.cpp" if model == "qwen4-prompt" else "ollama") == "llama.cpp"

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
            available = {m.get("id"): m for m in result.json()["data"]}
            row = available.get(model) or available.get(model + ":latest") or {}
            native = (row.get("meta") or {}).get("n_ctx_train") or row.get("context_length")
            limits = {"context_length": native} if type(native) is int and native > 0 else {}
            try:
                if llama:
                    limits["runtime_context_length"] = await qwen_context(client, base)
                else:
                    limits.update(await ollama_runtime(client, base, model, configured))
            except (httpx.HTTPError, KeyError, TypeError, ValueError, AttributeError):
                pass
        if model not in available and model + ":latest" not in available:
            raise HTTPException(503, "Model unavailable")
        return {"object": "list", "data": [{"id": model, "type": "chat", "object": "model",
                "vision": model == "wut-friend" or (model == "qwen4-prompt" and os.environ.get("AICC_QWEN4_VISION") == "1"), "owned_by": "llama.cpp" if llama else "ollama",
                "gpu": await asyncio.to_thread(gpu_memory), **limits}]}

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
        if not isinstance(body, dict) or body.get("model") != model or not isinstance(body.get("messages"), list) or not body["messages"]:
            raise HTTPException(400, "Invalid model or messages")
        if model == "wut-friend" and not body.get("tools"):
            body.setdefault("reasoning_effort", "none")
        try:
            validate_media(body["messages"])
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if model == "qwen4-prompt":
            apply_mali_prompt(body["messages"])
            body.setdefault("temperature", 0.4)
        client = httpx.AsyncClient(timeout=600, trust_env=False)
        try:
            if llama:
                try:
                    if any(isinstance(m.get("content"), list) for m in body["messages"]):
                        # Template endpoints can reject media before inference.
                        # Never let an estimate prevent the actual API request.
                        remaining = await qwen_context(client, base) - estimate_prompt(body) - 16
                        if remaining > 0:
                            body["max_tokens"] = min(remaining, body.get("max_tokens") or body.get("max_completion_tokens") or remaining)
                            body.pop("max_completion_tokens", None)
                    else:
                        body["max_tokens"] = await qwen_output_budget(client, base, body)
                        body.pop("max_completion_tokens", None)
                except (httpx.HTTPError, KeyError, TypeError, ValueError):
                    pass
            else:
                await budget_ollama(client, base, body, configured)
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
                host="127.0.0.1" if os.environ.get("AICC_SHARE") == "1" else "0.0.0.0",
                port=port, access_log=False)
