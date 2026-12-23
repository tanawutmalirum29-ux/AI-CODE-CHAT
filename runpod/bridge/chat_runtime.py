"""Bounded local runtime probes. No user-supplied upstream URL or remote media."""
import json
import re
import subprocess
import sys
import urllib.request

MIB = 1024 * 1024


def validate_media(messages):
    if not isinstance(messages, list):
        raise ValueError("Bad messages")
    for message in messages:
        if not isinstance(message, dict):
            raise ValueError("Bad message")
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            kind = part.get("type") if isinstance(part, dict) else None
            if kind == "text" and isinstance(part.get("text"), str):
                continue
            if kind not in ("image_url", "video_url") or not isinstance(part.get(kind), dict):
                raise ValueError("Invalid content")
            mime = r"image/(?:png|jpeg|webp)" if kind == "image_url" else r"video/(?:mp4|webm)"
            url = part[kind].get("url")
            if not isinstance(url, str) or not re.fullmatch("data:" + mime + r";base64,[A-Za-z0-9+/]+={0,2}", url):
                raise ValueError("Inline JPEG, PNG, WebP, MP4 or WebM only")


def gpu_memory():
    try:
        raw = subprocess.check_output(["nvidia-smi", "-i", "0", "--query-gpu=memory.total,memory.free",
                                       "--format=csv,noheader,nounits"], timeout=3, text=True,
                                      stderr=subprocess.DEVNULL)
        total, free = map(int, raw.strip().split(","))
        if total > 0 and 0 <= free <= total:
            return {"total_mib": total, "free_mib": free}
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return {}


def positive(n):
    return n if type(n) is int and n > 0 else None


def ollama_limits(show, loaded=None, configured=None):
    info = show.get("model_info") or {}
    arch = info.get("general.architecture")
    native = positive(info.get(f"{arch}.context_length"))
    params = re.search(r"(?m)^num_ctx\s+(\d+)", show.get("parameters") or "")
    actual = positive((loaded or {}).get("context_length")) or (int(params[1]) if params else configured)
    out = {}
    if native:
        out["context_length"] = native
    if positive(actual):
        out["runtime_context_length"] = min(actual, native or actual)
    return out


def fit_context(show, weights, gpu):
    """Estimate the largest aligned FP16 KV cache using the actual GGUF layout."""
    info = show.get("model_info") or {}
    prefix = str(info.get("general.architecture")) + "."
    def field(key):
        return positive(info.get(prefix + key))
    layers = field("block_count")
    heads = field("attention.head_count")
    kv_heads = field("attention.head_count_kv") or heads
    width = field("embedding_length")
    native = field("context_length")
    free = positive(gpu.get("free_mib"))
    if not all([layers, heads, kv_heads, width, native, free, positive(weights)]):
        return None
    key = field("attention.key_length") or width // heads
    value = field("attention.value_length") or width // heads
    interval = field("full_attention_interval")
    if interval and interval <= layers:  # hybrid recurrent / full attention
        layers = (layers + interval - 1) // interval
    kv = layers * kv_heads * (key + value) * 2
    # Leave workspace for tensors, compute buffers and prompt prefill.
    room = (free - max(1024, free // 12)) * MIB - weights
    capacity = min(native, (room // kv // 256) * 256) if kv else 0
    return capacity if capacity > 0 else None


def estimate_prompt(body):
    # Never count base64 as language tokens. The loader accounts for media.
    count = 4 + len(json.dumps(body.get("tools", []), ensure_ascii=False).encode()) // 3
    for msg in body["messages"]:
        content = msg.get("content")
        if isinstance(content, list):
            for part in content:
                count += {"image_url": 256, "video_url": 1024}.get(part.get("type"), 0)
            content = "".join(part.get("text", "") for part in content if part.get("type") == "text")
        count += 6 + (len(str(content or "").encode()) + 2) // 3
        if msg.get("tool_calls"):
            count += len(json.dumps(msg["tool_calls"], ensure_ascii=False).encode()) // 3
    return count


async def ollama_runtime(client, base, model, configured=None):
    info = await client.post(base + "/api/show", json={"model": model}, timeout=3)
    info.raise_for_status()
    loaded = await client.get(base + "/api/ps", timeout=3)
    loaded.raise_for_status()
    row = next((m for m in loaded.json().get("models", [])
                if m.get("name") in {model, model + ":latest"}), None)
    return ollama_limits(info.json(), row, configured)


async def budget_ollama(client, base, body, configured=None):
    import httpx
    try:
        limits = await ollama_runtime(client, base, body["model"], configured)
    except (httpx.HTTPError, KeyError, TypeError, ValueError, AttributeError):
        return  # an OpenAI-compatible proxy may not expose Ollama metadata
    context = limits.get("runtime_context_length") or limits.get("context_length")
    if context:
        remaining = context - estimate_prompt(body) - 16
        requested = body.get("max_tokens", body.get("max_completion_tokens"))
        if remaining > 0 and (requested is None or positive(requested)):
            body["max_tokens"] = min(remaining, requested or remaining)
            body.pop("max_completion_tokens", None)


def inspect(port, model):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def call(path, data=None):
        req = urllib.request.Request(f"http://127.0.0.1:{int(port)}/api/{path}",
                                     data=json.dumps(data).encode() if data else None,
                                     headers={"Content-Type": "application/json"})
        with opener.open(req, timeout=8) as response:
            return json.load(response)
    show = call("show", {"model": model})
    names = {model, model + ":latest", model.removeprefix("library/")}
    entry = next((r for r in call("tags").get("models", [])
                  if r.get("name") in names or r.get("model") in names), {})
    gpu = gpu_memory()
    selected = fit_context(show, entry.get("size"), gpu)
    print(f"Ollama {model}: {ollama_limits(show)} GPU {gpu} context {selected or 'runtime default'}",
          file=sys.stderr)
    if selected:
        print(selected)


if __name__ == "__main__":
    try:
        inspect(*sys.argv[1:3])
    except (OSError, TypeError, ValueError, KeyError):
        print("No runtime estimate, keeping Ollama automatic context", file=sys.stderr)
