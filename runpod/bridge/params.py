"""ตรวจพารามิเตอร์คำขอ (JSON หรือ multipart form) ให้เป็น ImageRequest ที่ปลอดภัย"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Mapping

from errors import BridgeError
from settings import Settings

SEED_MAX = 4294967295
NOT_IMPLEMENTED_FIELDS = ("upscale", "face_detail", "hires", "hires_fix")


@dataclass
class ImageRequest:
    prompt: str
    model: str | None = None
    n: int = 1
    size: str | None = None
    negative_prompt: str = ""
    steps: int | None = None
    cfg_scale: float | None = None
    seed: int | None = None
    strength: float | None = None
    images: list[bytes] = field(default_factory=list)   # ภาพอ้างอิงจาก multipart
    mask: bytes | None = None
    memory_mode: str = "auto"
    allow_vae_tiling: bool = False
    mali: bool = False
    mali_turn: bool = False
    mali_mode: str = "auto"
    review: bool = True
    performance_mode: str = "auto"
    reserve_gib: float = 0.0
    benchmark_fresh: bool = False

    @property
    def kind(self) -> str:
        if not self.images:
            return "txt2img"
        return "inpaint" if self.mask else "img2img"


def _missing(v) -> bool:
    return v is None or (isinstance(v, str) and v.strip() == "")


def _number(v, name: str, lo: float, hi: float, integer: bool):
    if isinstance(v, bool):
        raise BridgeError(400, "invalid_parameter", f"{name} ต้องเป็นตัวเลข")
    try:
        x = float(v.strip() if isinstance(v, str) else v)
    except (TypeError, ValueError):
        raise BridgeError(400, "invalid_parameter", f"{name} ต้องเป็นตัวเลข")
    if not math.isfinite(x):
        raise BridgeError(400, "invalid_parameter", f"{name} ต้องเป็นตัวเลขที่จำกัด")
    if integer:
        if x != int(x):
            raise BridgeError(400, "invalid_parameter", f"{name} ต้องเป็นจำนวนเต็ม")
        x = int(x)
    if not (lo <= x <= hi):
        raise BridgeError(400, "invalid_parameter", f"{name} ต้องอยู่ระหว่าง {lo:g} ถึง {hi:g}")
    return x


def _text(v, name: str, limit: int) -> str:
    if not isinstance(v, str):
        raise BridgeError(400, "invalid_parameter", f"{name} ต้องเป็นข้อความ")
    v = v.strip()
    if len(v) > limit:
        raise BridgeError(400, "invalid_parameter", f"{name} ยาวเกิน {limit} ตัวอักษร")
    if "\x00" in v:
        raise BridgeError(400, "invalid_parameter", f"{name} มีอักขระไม่ถูกต้อง")
    return v


def parse_request(fields: Mapping[str, Any], s: Settings) -> ImageRequest:
    for k in NOT_IMPLEMENTED_FIELDS:
        v = fields.get(k)
        if not _missing(v) and str(v).strip().lower() not in ("0", "false", "no", "off"):
            raise BridgeError(400, "not_implemented", f"{k} ยังไม่รองรับใน Bridge เวอร์ชันนี้")
    prompt = fields.get("prompt")
    if _missing(prompt):
        raise BridgeError(400, "missing_prompt", "ต้องระบุ prompt")
    req = ImageRequest(prompt=_text(prompt, "prompt", s.max_prompt_chars))
    model = fields.get("model")
    if not _missing(model):
        req.model = _text(model, "model", 100)
    if not _missing(fields.get("n")):
        req.n = _number(fields["n"], "n", 1, s.max_images, True)
    if not _missing(fields.get("size")):
        req.size = _text(fields["size"], "size", 20)
    if not _missing(fields.get("negative_prompt")):
        req.negative_prompt = _text(fields["negative_prompt"], "negative_prompt", s.max_negative_chars)
    if not _missing(fields.get("steps")):
        req.steps = _number(fields["steps"], "steps", 1, s.max_steps, True)
    if not _missing(fields.get("cfg_scale")):
        req.cfg_scale = _number(fields["cfg_scale"], "cfg_scale", 1, 20, False)
    if not _missing(fields.get("seed")):
        req.seed = _number(fields["seed"], "seed", 0, SEED_MAX, True)
    if not _missing(fields.get("strength")):
        req.strength = _number(fields["strength"], "strength", 0.05, 1, False)
    req.benchmark_fresh = str(fields.get("benchmark_fresh", "")).lower() in ("true", "1")
    if not _missing(fields.get("performance_mode")):
        from paint_policy import MODES
        if fields["performance_mode"] not in MODES:
            raise BridgeError(400, "invalid_parameter", "performance_mode ไม่ถูกต้อง")
        req.performance_mode = fields["performance_mode"]
    if req.performance_mode == "custom":
        req.reserve_gib = _number(fields.get("reserve_gib", 3), "reserve_gib", .5, 16, False)
    if not _missing(fields.get("memory_mode")):
        mode = fields["memory_mode"]
        if mode not in ("auto", "maximum_compatibility", "balanced", "maximum_performance"):
            raise BridgeError(400, "invalid_parameter", "memory_mode ไม่ถูกต้อง")
        req.memory_mode = mode
    if not _missing(fields.get("allow_vae_tiling")):
        value = fields["allow_vae_tiling"]
        if str(value).lower() not in ("true", "false", "1", "0"):
            raise BridgeError(400, "invalid_parameter", "allow_vae_tiling ต้องเป็น true/false")
        req.allow_vae_tiling = str(value).lower() in ("true", "1")
    return req
