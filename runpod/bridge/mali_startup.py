"""Startup readiness and opt-in generation probes for Mali."""
import base64
import json
import re
import struct
import sys
import urllib.request
import zlib
from .mali_config import check_context, log_summary, check_offload


def probe(port, model, requested, path, mode):
    if mode not in ("ready", "text", "full"):
        raise ValueError("invalid startup probe mode")
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/props", timeout=10) as response:
        context = json.load(response)["default_generation_settings"]["n_ctx"]
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/v1/models", timeout=10) as response:
        meta = next(row["meta"] for row in json.load(response)["data"] if row["id"] == model)
    check_context(int(requested), context, meta)
    summary = log_summary(path)
    print("Qwen4 runtime", json.dumps(summary))
    try:
        verified_gpu = check_offload(summary, allow_unknown=mode == "ready")
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    if verified_gpu:
        print("มะลิใช้ VRAM สำหรับตาราง PLE และ token embedding แล้ว ปิดการอ่านแถวจากไฟล์ระหว่างตอบ")
    else:
        print("Qwen4 warning: GPU log fields unavailable, full offload unconfirmed; continuing ready-only startup", file=sys.stderr)
    if summary.get("unusedUnknown"):
        print("ตรวจชื่อ unused tensor ใน llama.log ก่อนสรุปว่าเป็น MTP", file=sys.stderr)
    if mode == "ready":
        print("Qwen4 ready: context verified; generation tests skipped")
        return
    body = {"model": model, "messages": [{"role": "user", "content": "Write only a short image prompt of a red apple on a wooden table."}], "max_tokens": 256, "temperature": 0.2, "chat_template_kwargs": {"enable_thinking": False}}
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=90) as response:
        result = json.load(response)
        content = result["choices"][0]["message"].get("content")
        print("Qwen4 probe timings", result.get("timings"))
    if not isinstance(content, str) or not content.strip():
        raise SystemExit("Qwen4 inference returned no text")
    print(f"Qwen4 text inference OK; context={context} tokens")
    if mode == "text":
        return
    # Two distinct generated PNGs with identical questions verify visual grounding,
    # not merely HTTP acceptance. No external images or dependencies are required.
    def chunk(kind, payload):
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload) & 0xffffffff)

    for expected, rgb in (("red", (255, 0, 0)), ("blue", (0, 0, 255))):
        side = 224
        raw = (b"\x00" + bytes(rgb) * side) * side
        png = (b"\x89PNG\r\n\x1a\n" +
               chunk(b"IHDR", struct.pack(">IIBBBBB", side, side, 8, 2, 0, 0, 0)) +
               chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
        body["messages"] = [{"role": "user", "content": [
            {"type": "text", "text": "What is the dominant color in this image? Answer with a single English color word."},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(png).decode("ascii")}}
        ]}]
        body["temperature"] = 0
        req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=90) as response:
            answer = json.load(response)["choices"][0]["message"].get("content") or ""
        colors = set(re.findall(r"\b(?:red|blue)\b", answer.lower()))
        if colors != {expected}:
            raise SystemExit(f"Qwen4 vision test failed: expected {expected}, got {answer[:120]!r}")
    print("Qwen4 VISION OK (red/blue image tests)")


if __name__ == "__main__":
    probe(*sys.argv[1:])
