"""Expose only authenticated OpenAI model listing and streaming chat for the local Qwen4 runtime."""
import asyncio
import os
import hmac
import json
import secrets
import sys
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from contextlib import asynccontextmanager
from chat_jobs import Chats
from chat_runtime import gpu_memory
from mali_config import log_summary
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
    response = await client.get(base + "/props", timeout=8)
    response.raise_for_status()
    context = response.json()["default_generation_settings"]["n_ctx"]
    if type(context) is not int or context < 1:
        raise ValueError("Invalid runtime context")
    return context


async def qwen_output_budget(client, base, body, context=None):
    context = context or await qwen_context(client, base)
    return output_budget(context, await qwen_prompt_tokens(client, base, body),
                         body.get("max_tokens", body.get("max_completion_tokens")))


async def qwen_prompt_tokens(client, base, body):
    formatted = await client.post(base + "/apply-template", timeout=12, json={
        k: body[k] for k in ("messages", "tools", "tool_choice", "chat_template_kwargs") if k in body
    })
    formatted.raise_for_status()
    tokens = await client.post(base + "/tokenize", timeout=12, json={
        "content": formatted.json()["prompt"], "add_special": True, "parse_special": True
    })
    tokens.raise_for_status()
    return len(tokens.json()["tokens"])


def create_app(port, upstream, model, key):
    if model != "qwen4-prompt":
        raise ValueError("Only the registered Mali model is available")
    @asynccontextmanager
    async def lifespan(app):
        try:
            await chats.start_control()
            yield
        finally:
            await chats.close()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    register_pairing(app, port, "chat", key)
    base = f"http://127.0.0.1:{upstream}"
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
                limits["runtime_context_length"] = await qwen_context(client, base)
                chats.gpu.metrics["context"] = limits["runtime_context_length"]
            except (httpx.HTTPError, KeyError, TypeError, ValueError, AttributeError):
                pass
        if model not in available and model + ":latest" not in available:
            raise HTTPException(503, "Model unavailable")
        return {"object": "list", "data": [{"id": model, "type": "chat", "object": "model",
                "capabilities": ["chat_jobs_v1"] + (["mali_context_v1"] if chats.mali else []), "vision": os.environ.get("AICC_QWEN4_VISION") == "1", "owned_by": "llama.cpp",
                "gpu": await asyncio.to_thread(gpu_memory), **limits}]}

    chats = Chats(base)
    chats.register(app, auth)

    @app.get("/v1/diagnostics")
    async def diagnostics(request: Request):
        auth(request)
        if root := os.getenv("AICC_LOCAL_ROOT"):
            chats.gpu.metrics.update(log_summary(Path(root) / "runpod/qwen4-prompt/llama.log"))
        return await chats.gpu.diagnostics()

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
