"""Bounded local runtime probes. No user-supplied upstream URL or remote media."""
import json
import re
import subprocess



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
