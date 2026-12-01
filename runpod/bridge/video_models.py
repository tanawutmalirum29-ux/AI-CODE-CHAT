"""Validated ComfyUI video-model profiles; IDs, never paths, come from API callers."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_FILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$")


class VideoConfigError(ValueError):
    pass


@dataclass(frozen=True)
class VideoModelSpec:
    id: str
    display_name: str
    diffusion_model: str
    text_encoder: str
    vae: str
    enabled: bool = True
    fps: int = 24
    max_seconds: int = 5


def _filename(value, label: str) -> str:
    if not isinstance(value, str) or not _FILE_RE.fullmatch(value):
        raise VideoConfigError(f"{label} ต้องเป็นชื่อไฟล์ ComfyUI ที่ปลอดภัย")
    if value.startswith("/") or ".." in value.split("/"):
        raise VideoConfigError(f"{label} ห้ามมี path traversal")
    return value


def parse_video_models(data) -> dict[str, VideoModelSpec]:
    raw_models = data.get("video_models", []) if isinstance(data, dict) else None
    if not isinstance(raw_models, list):
        raise VideoConfigError("video_models ต้องเป็นรายการ")
    models: dict[str, VideoModelSpec] = {}
    for raw in raw_models:
        if not isinstance(raw, dict):
            raise VideoConfigError("แต่ละ video model ต้องเป็น object")
        mid = raw.get("id")
        if not isinstance(mid, str) or not _ID_RE.fullmatch(mid):
            raise VideoConfigError(f"video model id ไม่ถูกต้อง: {mid!r}")
        if mid in models:
            raise VideoConfigError(f"video model id ซ้ำ: {mid}")
        try:
            fps = int(raw.get("fps", 24))
            max_seconds = int(raw.get("max_seconds", 5))
        except (TypeError, ValueError):
            raise VideoConfigError(f"{mid}: fps/max_seconds ต้องเป็นจำนวนเต็ม")
        if not 1 <= fps <= 60 or not 1 <= max_seconds <= 30:
            raise VideoConfigError(f"{mid}: fps/max_seconds อยู่นอกช่วงที่รองรับ")
        name = raw.get("display_name", mid)
        if not isinstance(name, str) or not name.strip() or len(name) > 200:
            raise VideoConfigError(f"{mid}: display_name ไม่ถูกต้อง")
        models[mid] = VideoModelSpec(
            id=mid,
            display_name=name.strip(),
            diffusion_model=_filename(raw.get("diffusion_model"), "diffusion_model"),
            text_encoder=_filename(raw.get("text_encoder"), "text_encoder"),
            vae=_filename(raw.get("vae"), "vae"),
            enabled=bool(raw.get("enabled", True)),
            fps=fps,
            max_seconds=max_seconds,
        )
    default = data.get("default_video_model") if isinstance(data, dict) else None
    if default is not None and default not in models:
        raise VideoConfigError("default_video_model ต้องตรงกับ video_models[].id")
    return models


def load_video_models(path: Path) -> dict[str, VideoModelSpec]:
    try:
        return parse_video_models(json.loads(Path(path).read_text(encoding="utf-8")))
    except (OSError, json.JSONDecodeError) as exc:
        raise VideoConfigError(f"อ่าน video model config ไม่ได้: {exc}") from exc
