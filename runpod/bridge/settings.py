"""ค่าตั้งของ Bridge อ่านจาก ENV (ไม่มีค่า Secret ใดฝังในโค้ด)"""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
MIN_KEY_LEN = 16


class SettingsError(ValueError):
    pass


def _num(env, name, default, lo, hi, cast):
    raw = env.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        v = cast(str(raw).strip())
    except ValueError:
        raise SettingsError(f"{name} ต้องเป็นตัวเลข")
    if not (lo <= v <= hi):
        raise SettingsError(f"{name} ต้องอยู่ระหว่าง {lo} ถึง {hi}")
    return v


def validate_comfy_url(url: str) -> str:
    """ComfyUI ต้องอยู่บนเครื่องเดียวกันเท่านั้น (127.0.0.1/localhost/::1) และเป็น http ธรรมดา"""
    u = urlparse(url)
    if u.scheme != "http" or not u.hostname or u.hostname.lower() not in LOOPBACK_HOSTS:
        raise SettingsError("COMFYUI_URL ต้องเป็น http://127.0.0.1:<port> เท่านั้น (ห้ามเปิด ComfyUI ออกนอกเครื่อง)")
    if u.username or u.password or u.path not in ("", "/") or u.query:
        raise SettingsError("COMFYUI_URL ต้องไม่มี user/path/query")
    return f"http://{u.netloc}"


@dataclass(frozen=True)
class Settings:
    api_key: str
    models_config: Path = HERE / "config" / "models.json"
    comfy_url: str = "http://127.0.0.1:8188"
    host: str = "0.0.0.0"
    port: int = 8001
    max_upload_bytes: int = 12 * 1024 * 1024      # ตรงกับ STUDIO_LIMITS.maxUploadBytes
    max_images: int = 4                            # ภาพต่อคำขอ และจำนวนไฟล์ภาพอ้างอิง
    min_side: int = 64
    max_side: int = 1536
    max_pixels: int = 1536 * 1024
    max_input_pixels: int = 4096 * 4096            # กัน decompression bomb ของภาพอัปโหลด
    max_steps: int = 80
    max_prompt_chars: int = 8000
    max_negative_chars: int = 2000
    concurrency: int = 1
    queue_max: int = 4                             # จำนวนคำขอที่รอคิวได้ (นอกเหนือจากที่กำลังทำงาน)
    request_timeout: float = 280.0                 # ทั้งคำขอ (รวมรอคิว) — ต่ำกว่า 300 วินาทีของ Studio
    comfy_timeout: float = 240.0                   # รอ ComfyUI ต่อ 1 ภาพ
    comfy_call_timeout: float = 30.0               # ต่อการเรียก HTTP แต่ละครั้ง
    poll_interval: float = 0.5
    mask_blur: float = 4.0

    def __post_init__(self):
        if len(self.api_key or "") < MIN_KEY_LEN:
            raise SettingsError(f"IMAGE_API_KEY ต้องตั้งค่าและยาวอย่างน้อย {MIN_KEY_LEN} ตัวอักษร")
        if self.concurrency != 1:
            raise SettingsError("GPU worker รองรับงานพร้อมกันครั้งละ 1 งานเท่านั้น")
        validate_comfy_url(self.comfy_url)

    @classmethod
    def from_env(cls, env=None) -> "Settings":
        env = os.environ if env is None else env
        cfg = env.get("IMAGE_MODELS_CONFIG", "").strip()
        return cls(
            api_key=env.get("IMAGE_API_KEY", ""),
            models_config=Path(cfg) if cfg else HERE / "config" / "models.json",
            comfy_url=env.get("COMFYUI_URL", "http://127.0.0.1:8188").strip() or "http://127.0.0.1:8188",
            host=env.get("HOST", "0.0.0.0").strip() or "0.0.0.0",
            port=_num(env, "PORT", 8001, 1, 65535, int),
            max_upload_bytes=_num(env, "IMAGE_MAX_UPLOAD_BYTES", 12 * 1024 * 1024, 1024, 64 * 1024 * 1024, int),
            max_images=_num(env, "IMAGE_MAX_IMAGES", 4, 1, 4, int),
            max_side=_num(env, "IMAGE_MAX_SIDE", 1536, 256, 4096, int),
            max_pixels=_num(env, "IMAGE_MAX_PIXELS", 1536 * 1024, 65536, 16_777_216, int),
            max_steps=_num(env, "IMAGE_MAX_STEPS", 80, 1, 150, int),
            concurrency=_num(env, "IMAGE_CONCURRENCY", 1, 1, 1, int),
            queue_max=_num(env, "IMAGE_QUEUE_MAX", 4, 0, 50, int),
            request_timeout=_num(env, "IMAGE_REQUEST_TIMEOUT", 280.0, 5.0, 3600.0, float),
            comfy_timeout=_num(env, "IMAGE_COMFY_TIMEOUT", 240.0, 5.0, 3600.0, float),
            mask_blur=_num(env, "IMAGE_MASK_BLUR", 4.0, 0.0, 32.0, float),
        )
