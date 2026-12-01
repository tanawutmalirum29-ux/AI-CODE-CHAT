"""แกนกลางของ Bridge: ตรวจโมเดล → รอคิว (จำกัดงานพร้อมกัน) → เตรียมภาพ → ส่ง ComfyUI → ดึงผลลัพธ์"""
from __future__ import annotations

import asyncio
import logging
import random
import time
import uuid

from PIL import Image, ImageOps

from comfy_client import ComfyClient
from errors import BridgeError
from imaging import auto_size, composite_inpaint, load_upload, parse_size, prepare_init_image, prepare_mask
from models_config import ModelSpec
from params import SEED_MAX, ImageRequest
from settings import Settings
from workflows import build_workflow

log = logging.getLogger("bridge.service")


class ImageService:
    def __init__(self, settings: Settings, comfy: ComfyClient, default_model: str, models: dict[str, ModelSpec]):
        self.s = settings
        self.comfy = comfy
        self.default_model = default_model
        self.models = models
        # slot pool: ใช้ชื่อไฟล์อัปโหลดตาม slot เพื่อให้ไฟล์ใน input/ ของ ComfyUI ไม่งอกไม่จำกัด
        self._slots: asyncio.Queue[int] = asyncio.Queue()
        for i in range(settings.concurrency):
            self._slots.put_nowait(i)
        self._waiting = 0
        self._client_id = "bridge-" + uuid.uuid4().hex[:12]

    # ---------- โมเดล ----------
    def _resolve(self, requested: str | None) -> ModelSpec:
        mid = requested or self.default_model
        spec = self.models.get(mid)   # ค้นด้วย id จาก config เท่านั้น — ไม่รับ path/ชื่อไฟล์จากผู้ใช้
        if spec is None or not spec.enabled:
            raise BridgeError(400, "model_not_found", "ไม่รู้จักโมเดลนี้ (ดูรายการจาก GET /v1/models)")
        if not spec.supported:
            raise BridgeError(400, "model_family_not_supported",
                              f"โมเดลตระกูล '{spec.family}' ยังไม่รองรับ")
        return spec

    async def list_models(self) -> list[dict]:
        names = set(await self.comfy.checkpoints())
        return [{"id": m.id, "object": "model", "created": 0, "owned_by": "local-comfyui"}
                for m in self.models.values() if m.enabled and m.supported and m.checkpoint in names]

    # ---------- คิว ----------
    async def _acquire(self, deadline: float) -> int:
        if not self._slots.empty():
            return self._slots.get_nowait()
        if self._waiting >= self.s.queue_max:
            raise BridgeError(429, "queue_full", "คิวสร้างภาพเต็ม ลองใหม่ภายหลัง", {"Retry-After": "15"})
        self._waiting += 1
        try:
            return await asyncio.wait_for(self._slots.get(), max(0.0, deadline - time.monotonic()))
        except asyncio.TimeoutError:
            raise BridgeError(504, "timeout", "รอคิวสร้างภาพนานเกินกำหนด")
        finally:
            self._waiting -= 1

    # ---------- สร้างภาพ ----------
    async def generate(self, req: ImageRequest) -> list[bytes]:
        spec = self._resolve(req.model)
        deadline = time.monotonic() + self.s.request_timeout

        # ตรวจ/เตรียมอินพุตก่อนเข้าคิว (ภาพเสีย/มาสก์ว่าง/ไฟล์ใหญ่ตอบ 4xx ทันที)
        init_png = mask_png = None
        img = mask_img = None
        if req.images:
            img = load_upload(req.images[0], self.s, "image")
            size = parse_size(req.size, self.s, default=None) or auto_size(img.size, self.s)
            init_png = prepare_init_image(img, size)
            if req.mask:
                mask_img = load_upload(req.mask, self.s, "mask")
                mask_png = prepare_mask(mask_img, img.size, size, self.s.mask_blur)
        else:
            size = parse_size(req.size, self.s)

        names = await self.comfy.checkpoints()
        if spec.checkpoint not in names:
            raise BridgeError(503, "model_unavailable", "ไม่พบไฟล์ checkpoint ของโมเดลนี้บน ComfyUI (ตรวจ config/models.json และโฟลเดอร์ checkpoints)")

        node_schemas = None
        if spec.family == "qwen":
            try:
                node_schemas = await self.comfy.qwen_workflow_schemas()
            except BridgeError as exc:
                if exc.code == "comfyui_unavailable":
                    raise
                raise BridgeError(503, "qwen_nodes_unavailable",
                                  "ComfyUI ยังไม่พร้อมสำหรับ Qwen: อัปเดต ComfyUI หรือเปิดใช้ TextEncodeQwenImageEditPlus") from exc

        slot = await self._acquire(deadline)
        pid: str | None = None
        try:
            await self.comfy.activate_model(spec.id)
            image_name = mask_name = None
            if init_png:
                image_name = await self.comfy.upload_image(f"bridge_init_{slot}.png", init_png)
            if mask_png:
                mask_name = await self.comfy.upload_image(f"bridge_mask_{slot}.png", mask_png)
            seed0 = req.seed if req.seed is not None else random.SystemRandom().randrange(SEED_MAX + 1)
            out: list[bytes] = []
            for i in range(req.n):
                wf = build_workflow(
                    req.kind, spec, prompt=req.prompt, negative=req.negative_prompt,
                    seed=(seed0 + i) % (SEED_MAX + 1),
                    steps=req.steps or spec.steps, cfg=req.cfg_scale or spec.cfg_scale, size=size,
                    strength=req.strength, image_name=image_name, mask_name=mask_name,
                    node_schemas=node_schemas)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise BridgeError(504, "timeout", "คำขอใช้เวลานานเกินกำหนด")
                pid = await self.comfy.queue_prompt(wf, self._client_id)
                refs = await self.comfy.wait_for_result(pid, min(self.s.comfy_timeout, remaining))
                generated = await self.comfy.fetch_image(refs[0])
                if req.mask and img is not None and mask_img is not None:
                    fitted = ImageOps.contain(img, size, method=Image.Resampling.LANCZOS)
                    scale = min(fitted.width / img.width, fitted.height / img.height)
                    source_blur = self.s.mask_blur / max(scale, 1e-6)
                    generated = composite_inpaint(generated, img, mask_img, source_blur)
                out.append(generated)
                pid = None
            return out
        except BaseException:
            # หมดเวลา/ผู้ใช้ตัดการเชื่อมต่อ/ข้อผิดพลาด → ยกเลิกงานที่ค้างใน ComfyUI เพื่อไม่ให้กิน GPU ต่อ
            if pid:
                await self.comfy.cancel(pid)
            raise
        finally:
            self._slots.put_nowait(slot)

    @property
    def waiting(self) -> int:
        return self._waiting

    @property
    def total_slots(self) -> int:
        return self.s.concurrency

    @property
    def free_slots(self) -> int:
        return self._slots.qsize()

    async def acquire_gpu_slot(self, deadline: float) -> int:
        return await self._acquire(deadline)

    def release_gpu_slot(self, slot: int) -> None:
        self._slots.put_nowait(slot)
