"""โหลด/ตรวจ config/models.json — ชื่อโมเดลที่ผู้ใช้ส่งมาต้องตรงกับ `id` ในไฟล์นี้เท่านั้น"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

KNOWN_FAMILIES = ("sdxl", "pony", "flux", "qwen")
SUPPORTED_FAMILIES = ("sdxl", "pony", "qwen")   # flux ยังไม่รองรับ (ต้องใช้ workflow คนละแบบ)
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_TOKEN_RE = re.compile(r"^[A-Za-z0-9_]{1,64}$")


class ConfigError(ValueError):
    pass


@dataclass(frozen=True)
class ModelSpec:
    id: str
    checkpoint: str
    family: str
    display_name: str = ""
    steps: int = 30
    cfg_scale: float = 6.0
    sampler: str = "dpmpp_2m"
    scheduler: str = "karras"
    clip_skip: int = 1                 # 1 = ไม่ข้าม, 2 = ข้าม 1 ชั้น (Pony แนะนำ 2)
    prompt_prefix: str = ""
    prompt_suffix: str = ""
    negative_prefix: str = ""
    negative_suffix: str = ""
    enabled: bool = True

    @property
    def supported(self) -> bool:
        return self.family in SUPPORTED_FAMILIES


def check_checkpoint_name(name) -> str:
    """ชื่อไฟล์ต้องเป็นชื่อสัมพัทธ์ ไม่มี path traversal (ชื่อจริงยังต้องตรงกับที่ ComfyUI รายงานอีกชั้น)"""
    if not isinstance(name, str) or not name.strip() or len(name) > 200:
        raise ConfigError("checkpoint ต้องเป็นชื่อไฟล์ (ข้อความไม่ว่าง ≤200 ตัวอักษร)")
    if "\x00" in name or "\\" in name or ":" in name or name.startswith("/") or ".." in name.split("/"):
        raise ConfigError(f"checkpoint ไม่ปลอดภัย: {name!r}")
    return name


def _text(d, key, limit=1000) -> str:
    v = d.get(key, "")
    if v is None:
        return ""
    if not isinstance(v, str) or len(v) > limit:
        raise ConfigError(f"{key} ต้องเป็นข้อความ ≤{limit} ตัวอักษร")
    return v.strip()


def _spec(raw: dict) -> ModelSpec:
    if not isinstance(raw, dict):
        raise ConfigError("แต่ละโมเดลต้องเป็น object")
    mid = raw.get("id")
    if not isinstance(mid, str) or not _ID_RE.match(mid):
        raise ConfigError(f"id ไม่ถูกต้อง: {mid!r} (ใช้ A-Z a-z 0-9 . _ - ไม่เกิน 64 ตัว)")
    family = str(raw.get("family", "sdxl")).lower()
    if family not in KNOWN_FAMILIES:
        raise ConfigError(f"{mid}: family ต้องเป็นหนึ่งใน {KNOWN_FAMILIES}")
    d = raw.get("defaults") or {}
    if not isinstance(d, dict):
        raise ConfigError(f"{mid}: defaults ต้องเป็น object")
    try:
        steps = int(d.get("steps", 30)); cfg = float(d.get("cfg_scale", 6.0)); clip_skip = int(raw.get("clip_skip", 1))
    except (TypeError, ValueError):
        raise ConfigError(f"{mid}: steps/cfg_scale/clip_skip ต้องเป็นตัวเลข")
    if not (1 <= steps <= 150) or not (1 <= cfg <= 30) or not (1 <= clip_skip <= 4):
        raise ConfigError(f"{mid}: ค่า steps(1-150)/cfg_scale(1-30)/clip_skip(1-4) เกินช่วง")
    sampler = str(d.get("sampler", "dpmpp_2m")); scheduler = str(d.get("scheduler", "karras"))
    if not _TOKEN_RE.match(sampler) or not _TOKEN_RE.match(scheduler):
        raise ConfigError(f"{mid}: sampler/scheduler ใช้ได้เฉพาะ a-z 0-9 _")
    return ModelSpec(
        id=mid, checkpoint=check_checkpoint_name(raw.get("checkpoint")), family=family,
        display_name=_text(raw, "display_name", 200) or mid, steps=steps, cfg_scale=cfg,
        sampler=sampler, scheduler=scheduler, clip_skip=clip_skip,
        prompt_prefix=_text(raw, "prompt_prefix"), prompt_suffix=_text(raw, "prompt_suffix"),
        negative_prefix=_text(raw, "negative_prefix"), negative_suffix=_text(raw, "negative_suffix"),
        enabled=bool(raw.get("enabled", True)),
    )


def parse_models(data) -> tuple[str | None, dict[str, ModelSpec]]:
    if isinstance(data, dict) and data.get("models") == [] and data.get("default_model") is None and data.get("video_models"):
        from video_models import parse_video_models
        if any(v.enabled for v in parse_video_models(data).values()):
            return None, {}
    if not isinstance(data, dict) or not isinstance(data.get("models"), list) or not data["models"]:
        raise ConfigError('ไฟล์ config ต้องเป็น {"models": [ ... ]} และมีอย่างน้อย 1 โมเดล')
    models: dict[str, ModelSpec] = {}
    for raw in data["models"]:
        spec = _spec(raw)
        if spec.id in models:
            raise ConfigError(f"id ซ้ำ: {spec.id}")
        models[spec.id] = spec
    default = data.get("default_model")
    if default is not None and default not in models:
        raise ConfigError(f"default_model ไม่อยู่ในรายการ: {default!r}")
    if default is None:
        default = next((m.id for m in models.values() if m.enabled and m.supported), next(iter(models)))
    return default, models


def load_models(path: Path) -> tuple[str | None, dict[str, ModelSpec]]:
    path = Path(path)
    if not path.is_file():
        raise ConfigError(f"ไม่พบไฟล์ {path} — คัดลอกจาก config/models.example.json แล้วใส่ชื่อไฟล์ checkpoint จริง")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise ConfigError(f"อ่าน {path} ไม่ได้: {e}")
    return parse_models(data)
