"""แกนกลางของ Bridge: ตรวจโมเดล → รอคิว (จำกัดงานพร้อมกัน) → เตรียมภาพ → ส่ง ComfyUI → ดึงผลลัพธ์"""
from __future__ import annotations

import asyncio
import logging
import os
import random
import time
import uuid
from dataclasses import asdict, replace

from PIL import Image, ImageOps

from comfy_client import ComfyClient
from errors import BridgeError
from imaging import auto_size, composite_inpaint, load_upload, parse_size, prepare_init_image, prepare_mask
from models_config import ModelSpec
from movie_workflows import TIWA, EDIT, image_schemas
from params import SEED_MAX, ImageRequest
from paint_policy import (PAINTER, add_residency_nodes, batch_allowed, pair_decode,
                          plan_paint, record_result)
from settings import Settings
from workflows import build_workflow
from output_cleanup import cleanup_output
from resource_manager import ResourceManager, media_plan
from gpu_control import GPUManager, managed_job

log = logging.getLogger("bridge.service")


class ImageService:
    def __init__(self, settings: Settings, comfy: ComfyClient, default_model: str, models: dict[str, ModelSpec]):
        self.s = settings
        self.comfy = comfy
        self.default_model = default_model
        self.models = models
        self.mali = None
        self.gpu = GPUManager()
        self.profile_storage = os.getenv("AICC_PAINT_PROFILE_DIR") or settings.job_dir
        self.paint_nodes = None
        self.latent_pair = None
        self.fresh_latent = None
        # slot pool: ใช้ชื่อไฟล์อัปโหลดตาม slot เพื่อให้ไฟล์ใน input/ ของ ComfyUI ไม่งอกไม่จำกัด
        self._slots: asyncio.Queue[int] = asyncio.Queue()
        for i in range(settings.concurrency):
            self._slots.put_nowait(i)
        self._waiting = 0
        self._client_id = "bridge-" + uuid.uuid4().hex[:12]
        self._quarantined: set[int] = set()
        self._cleanup_tasks: set[asyncio.Task] = set()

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
        if not self.models:
            return []
        names = set(await self.comfy.checkpoints()) if any(m.id not in (TIWA, EDIT) for m in self.models.values()) else set()
        result = []
        for model in self.models.values():
            if not (model.enabled and model.supported and (model.id in (TIWA, EDIT) or model.checkpoint in names)):
                continue
            if model.family == "qwen":
                # A checkpoint listing alone cannot establish that both workflows work.
                try:
                    if model.id in (TIWA, EDIT):
                        await image_schemas(self.comfy, model)
                    else:
                        await self._check_qwen_nodes(model)
                except BridgeError as exc:
                    log.warning("Qwen unavailable (%s)", exc.code)
                    continue
            result.append({"id": model.id, "object": "model", "created": 0,
                           "owned_by": "local-comfyui", "kind": "image",
                           "defaults": {"steps": model.steps, "cfg_scale": model.cfg_scale}})
        return result

    async def _check_qwen_nodes(self, model):
        schemas = await self.comfy.qwen_workflow_schemas()
        graph = build_workflow("img2img", model, prompt="check", negative="", seed=0,
                               steps=model.steps, cfg=model.cfg_scale, size=(512, 512),
                               image_name="check.png", node_schemas=schemas)
        expected = {node["class_type"]: set(node["inputs"]) for node in graph.values()}
        expected.pop("PreviewImage")
        expected["SaveImage"] = {"images", "filename_prefix"}
        for node in expected.keys() - schemas.keys() - {"CheckpointLoaderSimple"}:
            schemas[node] = await self.comfy.object_info(node)
        for node, schema in schemas.items():
            inputs = schema.get(node, {}).get("input", {})
            required = set(inputs.get("required", {}))
            available = required | set(inputs.get("optional", {}))
            if not required <= expected[node] <= available:
                raise BridgeError(503, "qwen_nodes_unavailable", f"ตรวจ schema ของ {node} ไม่ผ่าน")

    # ---------- คิว ----------
    async def _acquire(self, deadline: float) -> int:
        if not self._slots.empty():
            slot = self._slots.get_nowait()
            return await self._wait_gpu_idle(slot, deadline)
        if self._waiting >= self.s.queue_max:
            raise BridgeError(429, "queue_full", "คิวสร้างภาพเต็ม ลองใหม่ภายหลัง", {"Retry-After": "15"})
        self._waiting += 1
        try:
            slot = await asyncio.wait_for(self._slots.get(), max(0.0, deadline - time.monotonic()))
            return await self._wait_gpu_idle(slot, deadline)
        except asyncio.TimeoutError:
            raise BridgeError(504, "timeout", "รอคิวสร้างภาพนานเกินกำหนด")
        finally:
            self._waiting -= 1

    async def _wait_gpu_idle(self, slot, deadline):
        try:
            while True:
                queue = await self.comfy.queue_state()
                if queue.get("queue_running") == [] and queue.get("queue_pending") == []:
                    return slot
                if time.monotonic() >= deadline:
                    raise BridgeError(504, "timeout", "GPU ยังมีงานเดิมอยู่; ไม่โหลดโมเดลซ้อน")
                await asyncio.sleep(min(self.s.poll_interval, 1))
        except BaseException:
            self._slots.put_nowait(slot)
            raise

    async def settle_cleanup(self, context):
        slot = context.manager.recovery_slot
        if slot is not None:
            context.manager.recovery_slot = None
        else:
            slot = await asyncio.wait_for(self._slots.get(), self.s.job_queue_timeout)
        pid = context.record.get("prompt_id") or context.record.get("cleanup_prompt_id")
        settled = await self.comfy.cancel_and_wait(pid, self.s.job_cancel_timeout) if pid else False
        if not pid:
            try:
                q = await self.comfy.queue_state()
                settled = not (q.get("queue_running") or q.get("queue_pending"))
            except BridgeError:
                pass
        if settled:
            self._slots.put_nowait(slot)
            context.manager.finish_cleanup(context.id)
        else:
            self._quarantine(slot, pid, context)
        return settled

    def _quarantine(self, slot, pid, context=None):
        self._quarantined.add(slot)
        if context:
            try:
                context.update(cleanup_pending=True, cleanup_prompt_id=pid)
            except Exception:
                # Disk failure must never prevent GPU cleanup. The already-durable
                # submission marker still permits reconciliation after restart.
                context.record.update(cleanup_pending=True, cleanup_prompt_id=pid)
                log.error("Unable to persist cleanup marker; GPU slot remains quarantined")
        task = asyncio.create_task(self._release_when_idle(slot, pid, context))
        self._cleanup_tasks.add(task)
        task.add_done_callback(self._cleanup_tasks.discard)

    async def _download(self, ref, context=None):
        if context is None:
            return await self.comfy.fetch_image(ref)
        deadline = min(context.deadline, time.monotonic() + self.s.job_download_timeout)
        while True:
            try:
                return await self.comfy.fetch_image(ref, timeout=max(1, deadline - time.monotonic()))
            except BridgeError as exc:
                if exc.code not in ("comfyui_unavailable", "comfyui_error"):
                    raise
                if time.monotonic() >= deadline:
                    raise BridgeError(504, "download_timeout", "ดาวน์โหลดผลภาพเกินเวลาที่กำหนด; ไม่มีการสร้างภาพซ้ำ") from exc
                context.update(reconnecting=True)
                await asyncio.sleep(min(2, self.s.poll_interval))

    # ---------- สร้างภาพ ----------
    def validate_request(self, req: ImageRequest):
        """Local validation happens before a durable job is admitted."""
        spec = self._resolve(req.model)
        init_png = mask_png = None
        img = mask_img = None
        if spec.id in (TIWA, EDIT):
            if req.mask or (spec.id == EDIT) != bool(req.images) or len(req.images) > 3:
                raise BridgeError(422, "unsupported_input_count", "ทิวาใช้ข้อความ ทิวา Edit รับภาพ 1–3 ภาพ ไม่มี mask")
            for data in req.images[1:]:
                load_upload(data, self.s, "image")
        elif len(req.images) > 1:
            # This is the final ComfyUI API. A single LoadImage workflow cannot
            # process a second reference. Never report success with a partial input.
            raise BridgeError(422, "unsupported_input_count", "ComfyUI workflow นี้ใช้ภาพเดียว ได้รับหลายไฟล์และไม่ได้เริ่มงาน")
        if req.images:
            img = load_upload(req.images[0], self.s, "image")
            size = parse_size(req.size, self.s, default=None) or auto_size(img.size, self.s)
            init_png = prepare_init_image(img, size)
            if req.mask:
                mask_img = load_upload(req.mask, self.s, "mask")
                if req.mali_mode == "inpaint":
                    colors = mask_img.convert("RGBA").getcolors(2) if mask_img.size == img.size else None
                    if not colors or {c for _, c in colors} != {(0, 0, 0, 255), (255, 255, 255, 255)}:
                        raise BridgeError(400, "invalid_focus_mask", "ต้องใช้ Mask ขาวดำขนาดเท่ากับภาพครอป")
                mask_png = prepare_mask(mask_img, img.size, size, 0 if req.mali_mode == "inpaint" else self.s.mask_blur)
        else:
            size = parse_size(req.size, self.s)
        return spec, size, init_png, mask_png, img, mask_img

    async def _reconcile_submission(self, client_id: str, grace: float) -> str:
        deadline = time.monotonic() + grace
        while True:
            try:
                pid = await self.comfy.find_client_prompt(client_id)
                if pid:
                    return pid
            except BridgeError:
                pass
            if time.monotonic() >= deadline:
                raise BridgeError(502, "submission_unknown", "ยืนยันไม่ได้ว่า ComfyUI รับงานหรือไม่; ไม่ส่งซ้ำโดยอัตโนมัติเพื่อป้องกันงานซ้ำ")
            await asyncio.sleep(min(2.0, self.s.poll_interval))

    async def _recover(self, req, context):
        """Attach to the SAME ComfyUI prompt, or fail honestly after executor loss."""
        slot = context.manager.recovery_slot
        if slot is not None:
            context.manager.recovery_slot = None
        else:
            slot = await asyncio.wait_for(self._slots.get(), self.s.job_queue_timeout)
        pid = context.record.get("prompt_id")
        settled = True
        watcher = None
        try:
            if not pid:
                settled = False
                pid = await self._reconcile_submission(context.record["submission_client_id"], self.s.job_network_grace)
                context.prompt_submitted(pid)
                settled = True
            context.workflow = context.record.get("workflow") or {}
            ready = asyncio.Event()
            watcher = asyncio.create_task(self.comfy.watch_events(context.record["submission_client_id"], context.on_event, ready))
            refs = await self.comfy.wait_for_result(pid, max(0, context.deadline - time.monotonic()), context=context)
            expected = 2 if context.workflow.get("93", {}).get("class_type") == "LatentBatch" else 1
            if len(refs) != expected:
                raise BridgeError(502, "image_count_mismatch", "จำนวนภาพไม่ตรงกับงานที่ส่งไป")
            images = [await self._download(ref, context) for ref in refs]
            if req.mask:
                data = images[0]
                _, size, _, _, img, mask = self.validate_request(req)
                fitted = ImageOps.contain(img, size, method=Image.Resampling.LANCZOS)
                scale = min(fitted.width / img.width, fitted.height / img.height)
                images[0] = composite_inpaint(data, img, mask, 0 if req.mali_mode == "inpaint" else self.s.mask_blur / max(scale, 1e-6))
            context.save_outputs(context.record["image_index"], images, None)
            for ref in refs:
                cleanup_output(ref)
            self.comfy.note_model_completed(context.record["model"])
            context.metric(recovered_executor=True, per_image_seconds_measurement="recovered image duration unavailable")
            pid = None
        except BaseException:
            self.comfy.mark_model_unknown()
            if not context.shutting_down:
                if pid:
                    settled = await asyncio.shield(self.comfy.cancel_and_wait(pid, self.s.job_cancel_timeout))
            raise
        finally:
            if watcher:
                watcher.cancel()
                await asyncio.gather(watcher, return_exceptions=True)
            if settled or context.shutting_down:
                self._slots.put_nowait(slot)
            else:
                self._quarantine(slot, pid, context)
        if len(context.record["outputs"]) < req.n:
            return await self.generate(req, context=context)
        return []

    async def _release_when_idle(self, slot: int, prompt_id: str | None, context=None):
        """Quarantine a slot after uncertain cancellation; do not overlap GPU work."""
        try:
            while True:
                try:
                    q = await self.comfy.queue_state()
                    items = [*(q.get("queue_running") or []), *(q.get("queue_pending") or [])]
                    ids = [it[1] for it in items if isinstance(it, (list, tuple)) and len(it) > 1]
                    if not ids or (prompt_id is not None and prompt_id not in ids):
                        self._slots.put_nowait(slot)
                        if context and not context.shutting_down:
                            context.manager.finish_cleanup(context.id)
                        return
                    if prompt_id:
                        await self.comfy.cancel(prompt_id)
                except BridgeError:
                    pass
                await asyncio.sleep(5)
        finally:
            self._quarantined.discard(slot)

    async def _workflow_schemas(self, spec, req):
        movie = spec.id in (TIWA, EDIT)
        if not movie and spec.checkpoint not in await self.comfy.checkpoints():
            raise BridgeError(503, "model_unavailable", "ไม่พบไฟล์ checkpoint ของโมเดลนี้บน ComfyUI (ตรวจ config/models.json และโฟลเดอร์ checkpoints)")
        node_schemas = None
        if movie:
            node_schemas = await image_schemas(self.comfy, spec)
        elif spec.family == "qwen":
            try:
                node_schemas = await self.comfy.qwen_workflow_schemas()
            except BridgeError as exc:
                if exc.code == "comfyui_unavailable":
                    raise
                raise BridgeError(503, "qwen_nodes_unavailable", "ComfyUI ยังไม่พร้อมสำหรับ Qwen: อัปเดต ComfyUI หรือเปิดใช้ TextEncodeQwenImageEditPlus") from exc
        # A unique SaveImage input prevents cached UI filenames from referring to
        # files already copied/deleted by Bridge. Sampler/model caches stay intact.
        try:
            save_schema = await self.comfy.object_info("SaveImage")
        except BridgeError as exc:
            if getattr(exc, "upstream_status", None) == 404:
                raise BridgeError(503, "missing_node", "ไม่พบ SaveImage บน ComfyUI; อัปเดต ComfyUI ก่อนรับงาน") from exc
            raise
        save_inputs = (save_schema.get("SaveImage", {}).get("input") or {}).get("required") or {}
        if not all(name in save_inputs for name in ("images", "filename_prefix")):
            raise BridgeError(503, "missing_node", "ComfyUI ต้องมี SaveImage พร้อม images และ filename_prefix เพื่อเก็บผลอย่างปลอดภัย")
        if req.allow_vae_tiling:
            node_schemas = dict(node_schemas or {})
            for node in ("VAEDecodeTiled", "VAEEncodeTiled"):
                node_schemas[node] = await self.comfy.object_info(node)
        return node_schemas

    async def _paint_capabilities(self, spec, req):
        if spec.id != PAINTER or spec.family != "qwen":
            return False
        async def has(name, expected, outputs):
            try:
                schema = (await self.comfy.object_info(name)).get(name, {})
                fields = schema.get("input", {}).get("required", {})
                return (set(fields) == set(expected) and all(fields[k][0] == v for k, v in expected.items())
                        and schema.get("output") == outputs)
            except (BridgeError, AttributeError, TypeError, IndexError, KeyError):
                return False
        if self.paint_nodes is None:
            base = {"model": "MODEL", "clip": "CLIP", "vae": "VAE"}
            self.paint_nodes = (await has("AICCPaintReport", {**base, "images": "IMAGE", "ticket": "STRING"}, ["IMAGE"])
                                and await has("AICCPaintLoad", {**base, "headroom_mib": "INT"}, list(base.values())))
        if req.benchmark_fresh and self.fresh_latent is None:
            self.fresh_latent = await has("AICCFreshLatent", {"latent":"LATENT", "ticket":"STRING"}, ["LATENT"])
        if req.n > 1 and self.latent_pair is None and req.performance_mode in ("maximum_speed", "cost_efficient"):
            self.latent_pair = await has("LatentBatch", {"samples1": "LATENT", "samples2": "LATENT"}, ["LATENT"])
        return self.paint_nodes

    async def _paint_plan(self, resources, spec, req, size, attempt=0):
        mode = None if req.memory_mode == "auto" else req.memory_mode
        plan = await asyncio.to_thread(resources.plan, spec, mode, attempt)
        media_plan(plan, *size, outputs=req.n)
        warm = getattr(self.comfy, "_loaded_model_id", None) == spec.id
        policy = await asyncio.to_thread(plan_paint, plan, req, size, self.profile_storage, warm)
        if attempt:
            policy.update(serial=True, preload=False, retrySafe=True)
        plan["paint"] = policy
        return plan

    @managed_job
    async def generate(self, req: ImageRequest, *, context=None) -> list[bytes]:
        if context and context.record.get("submission_started"):
            return await self._recover(req, context)
        spec, size, init_png, mask_png, img, mask_img = self.validate_request(req)
        if context and context.record.get("model_snapshot") and context.record["model_snapshot"] != asdict(spec):
            raise BridgeError(409, "model_configuration_changed", "ค่าตั้งโมเดลเปลี่ยนหลังรับงาน; ไม่เปลี่ยนคุณภาพของงานเดิมโดยอัตโนมัติ โปรดส่งงานใหม่")
        deadline = time.monotonic() + self.s.request_timeout if context is None else context.deadline
        if context:
            context.update(model=spec.id, quality={
                "model": spec.id, "steps": req.steps or spec.steps, "cfg_scale": req.cfg_scale or spec.cfg_scale,
                "sampler": spec.sampler, "scheduler": spec.scheduler, "batch_size": 1,
                "width": size[0], "height": size[1], "weight_precision": "unchanged"})
        output_id = context.id if context else uuid.uuid4().hex
        paint_nodes = False
        if not req.mali_turn:
            node_schemas = await self._workflow_schemas(spec, req)

        queue_deadline = deadline
        if context:
            queue_left = self.s.job_queue_timeout - (time.time() - context.record["created_at"])
            queue_deadline = time.monotonic() + max(0, queue_left)
        try:
            slot = await self._acquire(queue_deadline)
        except BridgeError as exc:
            if context and exc.code == "timeout":
                raise BridgeError(504, "queue_timeout", "รอคิว GPU นานเกินกำหนด") from exc
            raise
        pid = None
        uncertain_submission = False
        settled = True
        watcher = None
        gpu_start = time.monotonic()
        media_start = None
        restore_chat = bool(self.mali and self.mali.alive)
        try:
            if context:
                if context.record.get("cancel_requested"):
                    raise asyncio.CancelledError()
                if not context.record.get("started_at"):
                    context.update(started_at=time.time())
                context.metric(queue_seconds=max(0, context.record["started_at"] - context.record["created_at"]))
                deadline = context.deadline
            self.gpu.metrics["serialPaint"] = req.performance_mode in ("low_vram", "maximum_quality", "stability")
            if req.mali:
                if not self.mali or not context:
                    raise BridgeError(503, "duo_required", "เปิดชุดมะลิ + พู่กัน (duo) ก่อนสร้างภาพ")
                if req.mali_turn:
                    # Keep the GPU slot through the decision and handoff. Persist the call
                    # before unloading Mali so a restart uses exactly the same prompt.
                    if not context.record.get("expanded"):
                        context.stage("planning")
                        # The model supplies only the instruction. The same validated
                        # source stays bound to this job for ComfyUI and visual review.
                        decision = await self.mali.choose(req.mali_mode, req.prompt, req.images[0] if req.images else None)
                        if "reply" in decision:
                            context.update(reply=decision["reply"], quality=None,
                                           metrics={**context.record["metrics"], "image_count": 0})
                            return []
                        context.update(**decision)
                    node_schemas = await self._workflow_schemas(spec, req)
                elif not context.record.get("expanded"):
                    context.stage("expanding")
                    context.update(expanded=await self.mali.expand(req.prompt))
                req = replace(req, prompt=context.record["expanded"])
                if req.mali_mode not in ("direct", "inpaint"):
                    context.stage("releasing")
            if context:
                context.stage("loading_model")
                self.gpu.metrics["queueSeconds"] = context.record["metrics"]["queue_seconds"]
            media_start = time.monotonic()
            resources = context.resources if context else ResourceManager(storage_path=self.s.job_dir)
            # Synchronous private requests use the same placement as queued jobs.
            paint_nodes = await self._paint_capabilities(spec, req)
            plan = await self._paint_plan(resources, spec, req, size)
            # Only the pre-handoff sample can determine if co-residency is safe.
            recovering = bool(context and context.record.get("submission_started"))
            cold, free = await self.gpu.prepare_media(self, spec, plan, size, recovering)
            if free or cold or self.gpu.parallel:
                plan = await self._paint_plan(resources, spec, req, size)
            policy = plan["paint"]
            # When both models are active the chat may allocate more KV.
            # Leave ComfyUI in its native dynamic mode until the next exclusive job.
            if self.gpu.parallel:
                policy["preload"] = False
            if req.performance_mode == "custom" and (plan["resources"].get("gpu", {}).get("memoryFreeMiB") or 0) < policy["reserveMiB"]:
                raise BridgeError(503, "gpu_busy", "VRAM ที่ว่างต่ำกว่าค่าสำรองที่กำหนด")
            self.gpu.metrics.update(residency="unknown", loadedMiB=None, offloadedMiB=None,
                                    paintTier=policy["tier"], paintMode=policy["mode"],
                                    reserveMiB=policy["reserveMiB"], tuned=policy["tuned"])
            media_start = time.monotonic()
            if context:
                context.profiler.sample(plan["resources"])
                context.metric(paint_mode=policy["mode"], paint_tier=policy["tier"],
                               hardware_profile=policy["key"], reserve_mib=policy["reserveMiB"],
                               preload_requested=bool(paint_nodes and policy["preload"]),
                               paint_nodes=paint_nodes, decode_batch=1, oom_count=0,
                               fresh_sampling=bool(req.benchmark_fresh and spec.id == PAINTER and self.fresh_latent))
            if context:
                context.metric(memory_profile=plan.get("profile"), memory_mode=plan.get("mode"),
                               resource_warnings=plan.get("warnings", []),
                               memory_active_profile=plan.get("active_profile"), memory_active_mode=plan.get("active_mode"),
                               memory_restart_required=plan.get("restart_required", False))
            if context and free:
                context.metric(vram_free_after_mali_mib=free)
            if context and self.gpu.parallel:
                context.metric(co_resident=True, vram_free_with_mali_mib=plan["resources"]["gpu"]["memoryFreeMiB"])
            if context:
                context.started = time.monotonic()  # exclude queue, prompt planning and handoff
                context.last_progress = context.started
            if context:
                context.metric(cold_start=None if recovering else cold, cache_state="unknown_after_restart" if recovering else ("cold" if cold is True else "warm" if cold is False else "unknown"))
            image_name = mask_name = None
            extra_names = []
            if spec.id == EDIT:
                # Preserve the native aspect of each reference, independently
                # of the output canvas. The Qwen node scales the visual inputs.
                init_png = prepare_init_image(img, img.size)
                for index, data in enumerate(req.images[1:], 2):
                    name = f"bridge_ref_{slot}_{index}.png"
                    if not recovering:
                        ref = load_upload(data, self.s, "image")
                        name = await self.comfy.upload_image(name, prepare_init_image(ref, ref.size))
                    extra_names.append(name)
            if init_png and not recovering:
                image_name = await self.comfy.upload_image(f"bridge_init_{slot}.png", init_png)
            elif init_png:
                image_name = f"bridge_init_{slot}.png"
            if mask_png and not recovering:
                mask_name = await self.comfy.upload_image(f"bridge_mask_{slot}.png", mask_png)
            elif mask_png:
                mask_name = f"bridge_mask_{slot}.png"
            seed0 = req.seed if req.seed is not None else random.SystemRandom().randrange(SEED_MAX + 1)
            out = []
            first = len(context.record.get("outputs") or []) if context else 0
            i = first
            while i < req.n:
                if i > first:
                    plan = await self._paint_plan(resources, spec, req, size)
                    policy = plan["paint"]
                    if self.gpu.parallel:
                        policy["preload"] = False
                image_start = time.monotonic()
                attempt = context.record.get("attempt", 0) if context else 0
                while True:
                    attempt_start = time.monotonic()
                    wf = build_workflow(
                        req.kind, spec, prompt=req.prompt, negative=req.negative_prompt,
                        seed=(seed0 + i) % (SEED_MAX + 1), steps=req.steps or spec.steps,
                        cfg=req.cfg_scale or spec.cfg_scale, size=size, strength=req.strength,
                        image_name=image_name, mask_name=mask_name, node_schemas=node_schemas,
                        focus=req.mali_mode == "inpaint", extra_names=extra_names,
                        **({"memory_options": {"vae_tiling": True, "tile_size": 512}} if req.allow_vae_tiling else {}))
                    group = 1
                    if paint_nodes:
                        add_residency_nodes(wf, policy, f"{output_id}_{i}")
                    if context and req.benchmark_fresh and self.fresh_latent and spec.id == PAINTER:
                        wf["94"] = {"class_type": "AICCFreshLatent", "inputs": {
                            "latent": wf["5"]["inputs"]["latent_image"], "ticket": f"{output_id}_{i}"}}
                        wf["5"]["inputs"]["latent_image"] = ["94", 0]
                    if (context and self.latent_pair and spec.id == PAINTER and not req.mask and not self.gpu.parallel
                            and not req.allow_vae_tiling and not attempt and batch_allowed(
                                policy, plan["resources"].get("gpu", {}).get("memoryFreeMiB"), req.n - i)):
                        group = 2
                        pair_decode(wf, (seed0 + i + 1) % (SEED_MAX + 1))
                    for output_node in wf.values():
                        if output_node.get("class_type") == "PreviewImage":
                            output_node["class_type"] = "SaveImage"
                            output_node["inputs"]["filename_prefix"] = f"bridge/image_{output_id}_{i}"
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise BridgeError(504, "processing_timeout" if context else "timeout", "คำขอใช้เวลานานเกินกำหนด")
                    client_id = f"bridge-image-{context.id}-{i}-{attempt}" if context else self._client_id
                    if context:
                        context.workflow = wf
                        ready = asyncio.Event()
                        watcher = asyncio.create_task(self.comfy.watch_events(client_id, context.on_event, ready))
                        try:
                            await asyncio.wait_for(ready.wait(), 3.2)
                        except asyncio.TimeoutError:
                            pass
                        context.stage("loading_model")
                    try:
                        if recovering:
                            pid = context.record.get("prompt_id")
                            if not pid:
                                uncertain_submission = True
                                pid = await self._reconcile_submission(context.record["submission_client_id"], self.s.job_network_grace)
                                uncertain_submission = False
                            context.prompt_submitted(pid)
                            recovering = False
                        else:
                            if context:
                                context.before_submit(client_id, wf, i)
                                uncertain_submission = True
                            submission = asyncio.create_task(self.comfy.queue_prompt(wf, client_id))
                            try:
                                pid = await asyncio.shield(submission)
                            except asyncio.CancelledError:
                                # urllib runs in a thread; cancellation cannot stop an
                                # in-flight POST. Settle it before releasing the slot.
                                try:
                                    pid = await asyncio.wait_for(asyncio.shield(submission), self.comfy.call_timeout + 5)
                                    uncertain_submission = False
                                    if context:
                                        context.prompt_submitted(pid)
                                except Exception:
                                    uncertain_submission = True
                                raise
                            except BridgeError as exc:
                                if context and exc.code in ("comfyui_unavailable", "comfyui_bad_response"):
                                    pid = await self._reconcile_submission(client_id, self.s.job_network_grace)
                                else:
                                    uncertain_submission = False
                                    raise
                            uncertain_submission = False
                            if context:
                                context.prompt_submitted(pid)
                        refs = await self.comfy.wait_for_result(
                            pid, remaining if context else min(self.s.comfy_timeout, remaining), context=context,
                            on_residency=self.gpu.metrics.update if not context and "91" in wf else None)
                        if context:
                            context.stage("saving")
                        if len(refs) != group:
                            raise BridgeError(502, "image_count_mismatch", "จำนวนภาพไม่ตรงกับงานที่ส่งไป")
                        post_started = time.monotonic()
                        images = [await self._download(ref, context) for ref in refs]
                        generated = images[0]
                        if req.mask and img is not None and mask_img is not None:
                            fitted = ImageOps.contain(img, size, method=Image.Resampling.LANCZOS)
                            scale = min(fitted.width / img.width, fitted.height / img.height)
                            generated = composite_inpaint(generated, img, mask_img, 0 if req.mali_mode == "inpaint" else self.s.mask_blur / max(scale, 1e-6))
                        if context:
                            images[0] = generated
                            context.save_outputs(i, images, time.monotonic() - image_start)
                            context.metric(postprocess_seconds=context.record["metrics"].get("postprocess_seconds", 0)
                                           + time.monotonic() - post_started)
                        else:
                            out.append(generated)
                        for ref in refs:
                            cleanup_output(ref)
                        i += group
                        self.comfy.note_model_completed(spec.id)
                        pid = None
                        break
                    except BridgeError as exc:
                        if exc.code == "cuda_oom":
                            if context:
                                context.metric(oom_count=context.record["metrics"]["oom_count"] + 1)
                            await asyncio.to_thread(record_result, self.profile_storage, policy, None, True)
                        if (context and exc.code == "cuda_oom" and attempt < self.s.job_oom_retries
                                and context.record["metrics"]["oom_retries"] < self.s.job_oom_retries):
                            settled = await self.comfy.cancel_and_wait(pid, self.s.job_cancel_timeout) if pid else True
                            if not settled:
                                raise BridgeError(503, "gpu_cleanup_unconfirmed", "ยืนยันการหยุดงานเดิมไม่ได้; หยุดคิว GPU เพื่อป้องกันงานซ้อน") from exc
                            self.gpu.parallel = False
                            async with self.gpu.guard:
                                if self.mali and self.mali.shared:
                                    await self.mali.sleep()
                                else:
                                    await self.comfy.free_memory(wait=True)
                            attempt += 1
                            plan = await self._paint_plan(resources, spec, req, size, attempt)
                            policy = plan["paint"]
                            m = context.record["metrics"]
                            context.metric(oom_retries=m["oom_retries"] + 1, recommended_memory_profile=plan.get("profile"),
                                           retry_overhead_seconds=m.get("retry_overhead_seconds", 0) + time.monotonic() - attempt_start,
                                           oom_recovery="exclusive GPU, native partial loading, single decode; sampling unchanged")
                            context.update(attempt=attempt, prompt_id=None, submission_started=False)
                            pid = None
                            if plan.get("blockers"):
                                raise exc
                            await self.gpu.prepare_media(self, spec, plan, size)
                            continue
                        raise
                    finally:
                        if watcher:
                            watcher.cancel()
                            await asyncio.gather(watcher, return_exceptions=True)
                            watcher = None
            if context:
                context.metric(processing_seconds=time.monotonic() - gpu_start, generation_seconds=time.monotonic() - media_start)
                if not self.gpu.parallel:
                    await asyncio.to_thread(record_result, self.profile_storage, policy, resources.peak_vram_bytes)
            self.gpu.state(spec.id, "READY")
            if (restore_chat and not self.mali.alive and not self.waiting and
                    not (req.mali and req.review) and not recovering):
                # Hand back a previously resident chat model only after the
                # graph settled, while this task still owns the scheduler slot.
                import httpx
                try:
                    async with httpx.AsyncClient(trust_env=False) as client:
                        await self.mali.wake(client)
                except Exception as exc:
                    self.gpu.error("qwen4-prompt", exc)  # Keep successful image output.
            if not recovering:
                self.gpu.metrics["imageSeconds"] = round(time.monotonic() - media_start, 3)
            return out
        except BaseException as exc:
            if context and media_start is not None and not uncertain_submission and not context.shutting_down:
                context.metric(generation_seconds=time.monotonic() - media_start)
            if media_start is None:
                if req.mali and not isinstance(exc, asyncio.CancelledError):
                    self.gpu.error("qwen4-prompt", exc)
            else:
                if isinstance(exc, asyncio.CancelledError):
                    self.gpu.state(spec.id, "IDLE")
                else:
                    self.gpu.error(spec.id, exc)
                self.comfy.mark_model_unknown()
            if not (context and context.shutting_down):
                if pid:
                    settled = await asyncio.shield(self.comfy.cancel_and_wait(pid, self.s.job_cancel_timeout))
                elif uncertain_submission:
                    settled = False
                if settled and getattr(exc, "code", None) == "cuda_oom":
                    self.gpu.parallel = False
                    async with self.gpu.guard:
                        if self.mali and self.mali.shared:
                            await self.mali.sleep()
                        else:
                            await self.comfy.free_memory(wait=True)
            raise
        finally:
            self.gpu.parallel = False
            # A cancellation during the final wait must not leak a slot or
            # allow a model switch while another chat is still using llama.
            task = asyncio.create_task(self._finish_slot(slot, watcher, settled, pid, context))
            self._cleanup_tasks.add(task)
            task.add_done_callback(self._cleanup_tasks.discard)
            await asyncio.shield(task)

    async def _finish_slot(self, slot, watcher, settled, pid, context):
        if watcher:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
        async with self.gpu.guard:
            if settled or (context and context.shutting_down):
                self._slots.put_nowait(slot)
            else:
                self._quarantine(slot, pid, context)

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
