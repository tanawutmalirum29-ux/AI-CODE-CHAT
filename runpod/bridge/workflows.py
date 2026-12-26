"""สร้าง ComfyUI workflow (API format) แยกตาม model family.

node id (ทุกเทมเพลตใช้ตรงกัน):
  1 CheckpointLoaderSimple  2 CLIPSetLastLayer  3 CLIPTextEncode(+)  4 CLIPTextEncode(-)
  5 EmptyLatentImage (txt2img) | LoadImage (img2img, inpaint)
  6 KSampler  7 VAEDecode  8 PreviewImage (ผลลัพธ์อยู่ใน temp ของ ComfyUI)
  9 VAEEncode (img2img, inpaint)  10 LoadImageMask  11 SetLatentNoiseMask (inpaint เท่านั้น)

Qwen ใช้ workflow แยก: CheckpointLoaderSimple + EmptySD3LatentImage +
TextEncodeQwenImageEditPlus + ConditioningZeroOut + KSampler. schema ของ
TextEncodeQwenImageEditPlus มาจาก object_info ของ ComfyUI ที่ runtime ไม่เดาชื่อ input.
"""
from __future__ import annotations

import copy
import json
from functools import lru_cache
from pathlib import Path
from typing import Any, Mapping

from errors import BridgeError
from models_config import ModelSpec
from video_models import VideoModelSpec
from movie_workflows import TIWA, EDIT, image_graph

WORKFLOW_DIR = Path(__file__).resolve().parent / "workflows"
KIND_FILES = {"txt2img": "sdxl_txt2img.json", "img2img": "sdxl_img2img.json", "inpaint": "sdxl_inpaint.json"}
DEFAULT_STRENGTH = {"img2img": 0.7, "inpaint": 0.7}
OUTPUT_NODE = "8"
QWEN_TARGET_SIZE = 896


@lru_cache(maxsize=None)
def _template(kind: str) -> dict:
    return json.loads((WORKFLOW_DIR / KIND_FILES[kind]).read_text(encoding="utf-8"))


def join_prompt(*parts: str) -> str:
    return ", ".join(p.strip().strip(",").strip() for p in parts if p and p.strip().strip(",").strip())


def _node_schema(node_schemas: Mapping[str, Any] | None, name: str) -> dict:
    raw = (node_schemas or {}).get(name)
    if not isinstance(raw, dict):
        raise BridgeError(503, "qwen_nodes_unavailable",
                          f"ComfyUI ยังไม่มี node {name} ที่ workflow Qwen ต้องใช้")
    # /object_info/{node} returns {node_name: node_info}; fixtures may pass node_info directly.
    info = raw.get(name, raw)
    if not isinstance(info, dict):
        raise BridgeError(503, "qwen_nodes_unavailable", f"อ่าน schema ของ {name} จาก ComfyUI ไม่ได้")
    return info


def _input_names(info: dict) -> set[str]:
    inputs = info.get("input")
    if not isinstance(inputs, dict):
        return set()
    names: set[str] = set()
    for section in ("required", "optional"):
        values = inputs.get(section)
        if isinstance(values, dict):
            names.update(k for k in values if isinstance(k, str))
    return names


def _input_spec(info: dict, field: str):
    inputs = info.get("input")
    if not isinstance(inputs, dict):
        return None
    for section in ("required", "optional"):
        values = inputs.get(section)
        if isinstance(values, dict) and field in values:
            return values[field]
    return None


def _validate_input_types(info: dict, name: str, expected: Mapping[str, str]) -> None:
    for field, wanted in expected.items():
        spec = _input_spec(info, field)
        actual = spec[0] if isinstance(spec, (list, tuple)) and spec else (
            spec.get("type") if isinstance(spec, dict) else None
        )
        if actual is not None and str(actual).upper() != wanted:
            raise BridgeError(503, "qwen_nodes_unavailable",
                              f"schema ของ {name} มีชนิด input ไม่ตรงกับ workflow")


def _require_inputs(node_schemas: Mapping[str, Any] | None, name: str,
                    required: Mapping[str, str]) -> set[str]:
    info = _node_schema(node_schemas, name)
    present = _input_names(info)
    if set(required) - present:
        raise BridgeError(503, "qwen_nodes_unavailable",
                          f"schema ของ {name} ขาด input ที่ workflow ต้องใช้")
    _validate_input_types(info, name, required)
    outputs = info.get("output")
    if isinstance(outputs, list) and name == "TextEncodeQwenImageEditPlus" and "CONDITIONING" not in outputs:
        raise BridgeError(503, "qwen_nodes_unavailable",
                          "TextEncodeQwenImageEditPlus ไม่ได้รายงาน output แบบ CONDITIONING")
    return present


def _build_qwen_workflow(kind: str, spec: ModelSpec, *, prompt: str, seed: int, steps: int, cfg: float,
                         size: tuple[int, int], image_name: str | None,
                         node_schemas: Mapping[str, Any] | None) -> dict:
    if kind not in KIND_FILES:
        raise ValueError(f"unknown workflow kind: {kind}")
    if kind != "txt2img" and not image_name:
        raise ValueError("image_name required")

    _require_inputs(node_schemas, "EmptySD3LatentImage", {"width": "INT", "height": "INT", "batch_size": "INT"})
    _require_inputs(node_schemas, "ConditioningZeroOut", {"conditioning": "CONDITIONING"})
    text_info = _node_schema(node_schemas, "TextEncodeQwenImageEditPlus")
    text_inputs = _require_inputs(node_schemas, "TextEncodeQwenImageEditPlus", {"clip": "CLIP", "prompt": "STRING"})
    image_input = next((name for name in ("image1", "image") if name in text_inputs), None)
    if kind != "txt2img" and image_input is None:
        raise BridgeError(503, "qwen_nodes_unavailable",
                          "TextEncodeQwenImageEditPlus ไม่มี input ภาพที่รองรับ")
    if image_input:
        _validate_input_types(text_info, "TextEncodeQwenImageEditPlus", {image_input: "IMAGE"})
    optional_types = {}
    if "vae" in text_inputs:
        optional_types["vae"] = "VAE"
    if "target_size" in text_inputs:
        optional_types["target_size"] = "INT"
    _validate_input_types(text_info, "TextEncodeQwenImageEditPlus", optional_types)

    positive_inputs: dict[str, Any] = {
        "clip": ["1", 1],
        "prompt": join_prompt(spec.prompt_prefix, prompt, spec.prompt_suffix),
    }
    if "vae" in text_inputs:
        positive_inputs["vae"] = ["1", 2]
    if image_name and image_input:
        positive_inputs[image_input] = ["8", 0]
    if "target_size" in text_inputs:
        positive_inputs["target_size"] = QWEN_TARGET_SIZE

    graph = {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": spec.checkpoint}},
        "2": {"class_type": "EmptySD3LatentImage", "inputs": {
            "width": int(size[0]), "height": int(size[1]), "batch_size": 1,
        }},
        "3": {"class_type": "TextEncodeQwenImageEditPlus", "inputs": positive_inputs},
        "4": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["3", 0]}},
        "5": {"class_type": "KSampler", "inputs": {
            "model": ["1", 0], "positive": ["3", 0], "negative": ["4", 0], "latent_image": ["2", 0],
            "seed": int(seed), "steps": int(steps), "cfg": float(cfg),
            "sampler_name": spec.sampler, "scheduler": spec.scheduler, "denoise": 1.0,
        }},
        "6": {"class_type": "VAEDecode", "inputs": {"samples": ["5", 0], "vae": ["1", 2]}},
        "7": {"class_type": "PreviewImage", "inputs": {"images": ["6", 0]}},
    }
    if image_name:
        graph["8"] = {"class_type": "LoadImage", "inputs": {"image": image_name}}
    return graph


def build_workflow(kind: str, spec: ModelSpec, *, prompt: str, negative: str, seed: int, steps: int, cfg: float,
                   size: tuple[int, int], strength: float | None = None,
                   image_name: str | None = None, mask_name: str | None = None,
                   node_schemas: Mapping[str, Any] | None = None,
                   memory_options: Mapping[str, Any] | None = None, focus: bool = False, extra_names=()) -> dict:
    if not spec.supported:
        # ห้ามใช้ workflow SDXL กับตระกูลที่ยังไม่มี workflow เฉพาะ เช่น FLUX
        raise BridgeError(400, "model_family_not_supported",
                          f"โมเดลตระกูล '{spec.family}' ยังไม่รองรับ")
    if kind not in KIND_FILES:
        raise ValueError(f"unknown workflow kind: {kind}")
    if spec.id in (TIWA, EDIT):
        names = [image_name, *extra_names] if image_name else []
        graph = image_graph(spec, prompt, negative, seed, size, steps, cfg, names)
        return apply_memory_options(graph, memory_options, node_schemas)
    if spec.family == "qwen":
        graph = _build_qwen_workflow(kind, spec, prompt=prompt, seed=seed, steps=steps, cfg=cfg,
                                     size=size, image_name=image_name, node_schemas=node_schemas)
        # A second visual reference is optional. The pixel boundary is enforced
        # independently when the result is composited, even on single-image nodes.
        if focus and mask_name:
            encoder = "TextEncodeQwenImageEditPlus"
            info = _node_schema(node_schemas, encoder)
            if "image2" in _input_names(info):
                _validate_input_types(info, encoder, {"image2": "IMAGE"})
                graph["9"] = {"class_type": "LoadImage", "inputs": {"image": mask_name}}
                inputs = graph["3"]["inputs"]
                inputs["image2"] = ["9", 0]
                inputs["prompt"] = ("Edit image 1 only in the white region of the mask in image 2. "
                                    "Keep the framing and alignment of image 1. " + inputs["prompt"])
        return apply_memory_options(graph, memory_options, node_schemas)
    wf = copy.deepcopy(_template(kind))
    wf["1"]["inputs"]["ckpt_name"] = spec.checkpoint
    wf["2"]["inputs"]["stop_at_clip_layer"] = -int(spec.clip_skip)
    wf["3"]["inputs"]["text"] = join_prompt(spec.prompt_prefix, prompt, spec.prompt_suffix)
    wf["4"]["inputs"]["text"] = join_prompt(spec.negative_prefix, negative, spec.negative_suffix)
    k = wf["6"]["inputs"]
    k.update(seed=int(seed), steps=int(steps), cfg=float(cfg), sampler_name=spec.sampler, scheduler=spec.scheduler)
    if kind == "txt2img":
        wf["5"]["inputs"].update(width=int(size[0]), height=int(size[1]), batch_size=1)
        k["denoise"] = 1.0
    else:
        if not image_name or (kind == "inpaint" and not mask_name):
            raise ValueError("image_name/mask_name required")
        wf["5"]["inputs"]["image"] = image_name
        k["denoise"] = float(strength if strength is not None else DEFAULT_STRENGTH[kind])
        if kind == "inpaint":
            wf["10"]["inputs"]["image"] = mask_name
    return apply_memory_options(wf, memory_options, node_schemas)


def apply_memory_options(graph: dict, options: Mapping[str, Any] | None,
                         node_schemas: Mapping[str, Any] | None) -> dict:
    """Tiling is opt-in: no quality-affecting rewrite is implicit in a memory tier.

    Qwen's internal reference encoding remains owned by TextEncodeQwenImageEditPlus;
    replacing the standalone VAE nodes cannot tile that internal operation.
    Unknown required fields/schema changes fail closed instead of guessing CLI/nodes.
    """
    if not options or not options.get("vae_tiling"):
        return graph
    result = copy.deepcopy(graph)
    for node in result.values():
        original = node.get("class_type")
        if original not in {"VAEDecode", "VAEEncode"}:
            continue
        name = original + "Tiled"
        raw = (node_schemas or {}).get(name)
        info = raw.get(name, raw) if isinstance(raw, dict) else None
        required = info.get("input", {}).get("required", {}) if isinstance(info, dict) else {}
        source = "samples" if original == "VAEDecode" else "pixels"
        expected = {source: "LATENT" if original == "VAEDecode" else "IMAGE", "vae": "VAE", "tile_size": "INT"}
        if not isinstance(required, dict) or not set(expected).issubset(required):
            raise BridgeError(503, "memory_node_unavailable", f"ComfyUI ไม่มี schema {name} ที่รองรับ; ปิด VAE tiling หรืออัปเดต ComfyUI")
        for field, dtype in expected.items():
            spec = required[field]
            if not isinstance(spec, (list, tuple)) or not spec or spec[0] != dtype:
                raise BridgeError(503, "memory_node_unavailable", f"schema ของ {name} ไม่ตรงกับ workflow")
        inputs = {source: node["inputs"][source], "vae": node["inputs"]["vae"]}
        for field, spec in required.items():
            if field in inputs:
                continue
            metadata = spec[1] if isinstance(spec, (list, tuple)) and len(spec) > 1 and isinstance(spec[1], dict) else {}
            value = int(options.get("tile_size", 512)) if field == "tile_size" else metadata.get("default")
            if value is None or not isinstance(value, (int, float, str, bool)):
                raise BridgeError(503, "memory_node_unavailable", f"schema ของ {name} มี input ที่ยังไม่รองรับ")
            if isinstance(value, (int, float)):
                lo, hi, step = metadata.get("min"), metadata.get("max"), metadata.get("step")
                if lo is not None and value < lo or hi is not None and value > hi:
                    raise BridgeError(400, "invalid_memory_option", "VAE tile size อยู่นอกช่วงที่ ComfyUI รองรับ")
                if step and lo is not None and (value - lo) % step:
                    raise BridgeError(400, "invalid_memory_option", "VAE tile size ไม่ตรงกับ step ของ ComfyUI")
            inputs[field] = value
        node.update(class_type=name, inputs=inputs)
    return result


def build_wan_video_workflow(spec: VideoModelSpec, *, prompt: str, negative: str, seed: int,
                             seconds: int, width: int, height: int, image_name: str | None = None,
                             filename_prefix: str = "bridge/video") -> dict:
    """Build the native ComfyUI Wan 2.2 TI2V-5B API graph (one 24-fps clip, max 5s)."""
    if spec.id != "wan-2.2-ti2v-5b":
        raise BridgeError(400, "video_model_not_supported", "โมเดลวิดีโอนี้ยังไม่มี workflow ที่รองรับ")
    if not 1 <= seconds <= spec.max_seconds:
        raise BridgeError(400, "invalid_parameter", f"โมเดลนี้รองรับวิดีโอไม่เกิน {spec.max_seconds} วินาที")
    if width < 640 or height < 640 or width > 1280 or height > 1280:
        raise BridgeError(400, "invalid_parameter", "ขนาดวิดีโออยู่นอกช่วงที่รองรับ")
    # Wan temporal compression expects frame counts in the form 4n+1.
    frames = max(5, min(spec.max_seconds * spec.fps + 1, ((seconds * spec.fps) // 4) * 4 + 1))
    graph = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": spec.diffusion_model, "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": spec.text_encoder, "type": "wan", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": spec.vae}},
        "4": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["1", 0], "shift": 8.0}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": negative}},
        "7": {"class_type": "Wan22ImageToVideoLatent", "inputs": {
            "width": width, "height": height, "length": frames, "batch_size": 1, "vae": ["3", 0],
        }},
        "8": {"class_type": "KSampler", "inputs": {
            "model": ["4", 0], "positive": ["5", 0], "negative": ["6", 0], "latent_image": ["7", 0],
            "seed": seed, "steps": 20, "cfg": 5.0, "sampler_name": "uni_pc", "scheduler": "simple", "denoise": 1.0,
        }},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "CreateVideo", "inputs": {"images": ["9", 0], "fps": spec.fps}},
        "11": {"class_type": "SaveVideo", "inputs": {
            "video": ["10", 0], "filename_prefix": filename_prefix, "format": "auto", "codec": "auto",
        }},
    }
    if image_name:
        graph["7"]["inputs"]["start_image"] = ["12", 0]
        graph["12"] = {"class_type": "LoadImage", "inputs": {"image": image_name}}
    return graph


SULPHUR_ID = "sulphur-2-ltx-2.3"
SULPHUR_LORA = "ltx-2.3-22b-distilled-lora-1.1_fro90_ceil72_condsafe.safetensors"


def build_sulphur_video_workflow(spec: VideoModelSpec, *, prompt: str, negative: str, seed: int,
                                 seconds: int, width: int, height: int, image_name: str | None = None,
                                 filename_prefix: str = "bridge/video") -> dict:
    """Experimental native LTX AV graph, single-stage distilled sampling."""
    if spec.id != SULPHUR_ID or not 1 <= seconds <= spec.max_seconds:
        raise BridgeError(400, "invalid_parameter", "Sulphur model or duration is invalid")
    if not (640 <= width <= 1280 and 640 <= height <= 1280):
        raise BridgeError(400, "invalid_parameter", "Sulphur size is invalid")
    width, height = width // 32 * 32, height // 32 * 32
    frames = seconds * spec.fps // 8 * 8 + 1
    graph = {}
    def node(n, kind, **inputs):
        graph[str(n)] = {"class_type": kind, "inputs": inputs}
    node(1, "CheckpointLoaderSimple", ckpt_name=spec.diffusion_model)
    node(2, "LTXAVTextEncoderLoader", text_encoder=spec.text_encoder, ckpt_name=spec.diffusion_model, device="default")
    node(3, "LTXVAudioVAELoader", ckpt_name=spec.vae)
    node(4, "LoraLoaderModelOnly", model=["1", 0], lora_name=SULPHUR_LORA, strength_model=1.0)
    node(5, "CLIPTextEncode", clip=["2", 0], text=prompt)
    node(6, "CLIPTextEncode", clip=["2", 0], text=negative)
    node(7, "LTXVConditioning", positive=["5", 0], negative=["6", 0], frame_rate=float(spec.fps))
    node(8, "EmptyLTXVLatentVideo", width=width, height=height, length=frames, batch_size=1)
    video = ["8", 0]
    if image_name:
        node(20, "LoadImage", image=image_name)
        node(21, "LTXVImgToVideoInplace", vae=["1", 2], image=["20", 0], latent=video, strength=1.0, bypass=False)
        video = ["21", 0]
    node(9, "LTXVEmptyLatentAudio", frames_number=frames, frame_rate=float(spec.fps), batch_size=1, audio_vae=["3", 0])
    node(10, "LTXVConcatAVLatent", video_latent=video, audio_latent=["9", 0])
    node(11, "RandomNoise", noise_seed=seed)
    node(12, "CFGGuider", model=["4", 0], positive=["7", 0], negative=["7", 1], cfg=1.0)
    node(13, "KSamplerSelect", sampler_name="euler")
    node(14, "ManualSigmas", sigmas="1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0")
    node(15, "SamplerCustomAdvanced", noise=["11", 0], guider=["12", 0], sampler=["13", 0], sigmas=["14", 0], latent_image=["10", 0])
    node(16, "LTXVSeparateAVLatent", av_latent=["15", 0])
    node(17, "VAEDecodeTiled", samples=["16", 0], vae=["1", 2], tile_size=512, overlap=64, temporal_size=64, temporal_overlap=8)
    node(18, "LTXVAudioVAEDecode", samples=["16", 1], audio_vae=["3", 0])
    node(19, "CreateVideo", images=["17", 0], audio=["18", 0], fps=float(spec.fps))
    node(22, "SaveVideo", video=["19", 0], filename_prefix=filename_prefix, format="auto", codec="auto")
    return graph
