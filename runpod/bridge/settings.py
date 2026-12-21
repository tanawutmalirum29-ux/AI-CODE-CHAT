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
    # Durable asynchronous jobs have their own policy; legacy HTTP deadlines stay unchanged.
    job_dir: Path = HERE.parent / "data" / "image-jobs"
    job_queue_timeout: float = 86400.0
    job_max_seconds: float = 14400.0
    job_load_timeout: float = 3600.0
    job_processing_timeout: float = 10800.0
    job_no_progress_timeout: float = 1800.0
    job_network_grace: float = 180.0
    job_download_timeout: float = 180.0
    job_cancel_timeout: float = 15.0
    job_retention_seconds: float = 604800.0
    job_key_retention_seconds: float = 2592000.0
    job_max_records: int = 1000
    job_storage_max_bytes: int = 10 * 1024 ** 3
    job_disk_reserve_bytes: int = 1024 ** 3
    job_oom_retries: int = 1
    gpu_hourly_rate: float = 0.0
    ollama_port: int = 8000

    def __post_init__(self):
        if len(self.api_key or "") < MIN_KEY_LEN:
            raise SettingsError(f"IMAGE_API_KEY ต้องตั้งค่าและยาวอย่างน้อย {MIN_KEY_LEN} ตัวอักษร")
        if self.concurrency != 1:
            raise SettingsError("GPU worker รองรับงานพร้อมกันครั้งละ 1 งานเท่านั้น")
        validate_comfy_url(self.comfy_url)
        if self.job_key_retention_seconds < self.job_retention_seconds:
            raise SettingsError("IMAGE_JOB_KEY_RETENTION_SECONDS ต้องไม่น้อยกว่า IMAGE_JOB_RETENTION_SECONDS")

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
            ollama_port=_num(env, "AICC_OLLAMA_PORT", 8000, 1, 65535, int),
            max_upload_bytes=_num(env, "IMAGE_MAX_UPLOAD_BYTES", 12 * 1024 * 1024, 1024, 64 * 1024 * 1024, int),
            max_images=_num(env, "IMAGE_MAX_IMAGES", 4, 1, 4, int),
            max_side=_num(env, "IMAGE_MAX_SIDE", 1536, 256, 4096, int),
            max_pixels=_num(env, "IMAGE_MAX_PIXELS", 1536 * 1024, 65536, 16_777_216, int),
            max_steps=_num(env, "IMAGE_MAX_STEPS", 80, 1, 150, int),
            concurrency=_num(env, "IMAGE_CONCURRENCY", 1, 1, 1, int),
            queue_max=_num(env, "IMAGE_QUEUE_MAX", 4, 0, 50, int),
            request_timeout=_num(env, "IMAGE_REQUEST_TIMEOUT", 280.0, 5.0, 3600.0, float),
            comfy_timeout=_num(env, "IMAGE_COMFY_TIMEOUT", 240.0, 5.0, 3600.0, float),
            comfy_call_timeout=_num(env, "IMAGE_NETWORK_TIMEOUT", 30.0, 1.0, 120.0, float),
            poll_interval=_num(env, "IMAGE_POLL_INTERVAL", 0.5, 0.1, 10.0, float),
            mask_blur=_num(env, "IMAGE_MASK_BLUR", 4.0, 0.0, 32.0, float),
            job_dir=Path(env.get("IMAGE_JOB_DIR") or HERE.parent / "data" / "image-jobs"),
            job_queue_timeout=_num(env, "IMAGE_JOB_QUEUE_TIMEOUT", 86400.0, 5.0, 604800.0, float),
            job_max_seconds=_num(env, "IMAGE_JOB_MAX_SECONDS", 14400.0, 60.0, 604800.0, float),
            job_load_timeout=_num(env, "IMAGE_JOB_LOAD_TIMEOUT", 3600.0, 30.0, 604800.0, float),
            job_processing_timeout=_num(env, "IMAGE_JOB_PROCESSING_TIMEOUT", 10800.0, 30.0, 604800.0, float),
            job_no_progress_timeout=_num(env, "IMAGE_JOB_NO_PROGRESS_TIMEOUT", 1800.0, 30.0, 86400.0, float),
            job_network_grace=_num(env, "IMAGE_JOB_NETWORK_GRACE", 180.0, 5.0, 3600.0, float),
            job_download_timeout=_num(env, "IMAGE_JOB_DOWNLOAD_TIMEOUT", 180.0, 5.0, 3600.0, float),
            job_cancel_timeout=_num(env, "IMAGE_JOB_CANCEL_TIMEOUT", 15.0, 1.0, 120.0, float),
            job_retention_seconds=_num(env, "IMAGE_JOB_RETENTION_SECONDS", 604800.0, 60.0, 31536000.0, float),
            job_key_retention_seconds=_num(env, "IMAGE_JOB_KEY_RETENTION_SECONDS", 2592000.0, 60.0, 31536000.0, float),
            job_max_records=_num(env, "IMAGE_JOB_MAX_RECORDS", 1000, 1, 100000, int),
            job_storage_max_bytes=_num(env, "IMAGE_JOB_STORAGE_MAX_BYTES", 10 * 1024 ** 3, 1024 ** 2, 1024 ** 4, int),
            job_disk_reserve_bytes=_num(env, "IMAGE_JOB_DISK_RESERVE_BYTES", 1024 ** 3, 0, 1024 ** 4, int),
            job_oom_retries=_num(env, "IMAGE_JOB_OOM_RETRIES", 1, 0, 2, int),
            gpu_hourly_rate=_num(env, "GPU_HOURLY_RATE", 0.0, 0.0, 1000.0, float),
        )
