"""Movie-only Comfy graphs. No AIO checkpoint or TI2V fallback."""
import asyncio
if __package__:
    from .errors import BridgeError
else:
    from errors import BridgeError

TIWA = "qwen-image-2512"
EDIT = "qwen-image-edit-2511"
WEHA = "wan-2.2-i2v-a14b"
ENCODER = "qwen_2.5_vl_7b_fp8_scaled.safetensors"
VAE = "qwen_image_vae.safetensors"
LOW = "wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors"


def image_graph(spec, prompt, negative, seed, size, steps, cfg, images=()):
    edit = spec.id == EDIT
    if spec.id not in (TIWA, EDIT) or edit != bool(images) or len(images) > 3:
        raise BridgeError(422, "unsupported_input_count", "ทิวาใช้ข้อความ ส่วนทิวา Edit ใช้ภาพอ้างอิง 1–3 ภาพ")
    graph = {}
    def node(key, kind, **inputs):
        graph[str(key)] = {"class_type": kind, "inputs": inputs}
        return [str(key), 0]

    unet = node(1, "UNETLoader", unet_name=spec.checkpoint, weight_dtype="default")
    clip = node(2, "CLIPLoader", clip_name=ENCODER, type="qwen_image", device="default")
    vae = node(3, "VAELoader", vae_name=VAE)
    model = node(4, "ModelSamplingAuraFlow", model=unet, shift=3.1)
    refs = {f"image{i+1}": node(10+i, "LoadImage", image=name) for i, name in enumerate(images)}
    def encode(key, text):
        if edit:
            return node(key, "TextEncodeQwenImageEditPlus", clip=clip, vae=vae, prompt=text, **refs)
        return node(key, "CLIPTextEncode", clip=clip, text=text)
    latent = node(5, "EmptySD3LatentImage", width=size[0], height=size[1], batch_size=1)
    samples = node(6, "KSampler", model=model, positive=encode(7, prompt), negative=encode(8, negative),
                   latent_image=latent, steps=steps, cfg=cfg, seed=seed, sampler_name=spec.sampler,
                   scheduler=spec.scheduler, denoise=1.0)
    decoded = node(9, "VAEDecode", samples=samples, vae=vae)
    node(13, "PreviewImage", images=decoded)
    return graph


async def image_schemas(comfy, spec):
    # Require the split weights and all inputs, including the three reference
    # sockets, before revealing the model in the paired catalog.
    from video_service import _model_options
    graph = image_graph(spec, "test", "", 0, (512, 512), 40, 4, ["ref.png"]*3 if spec.id == EDIT else [])
    names = {n["class_type"] for n in graph.values()} - {"PreviewImage"}
    schemas = dict(zip(sorted(names), await asyncio.gather(*(comfy.object_info(n) for n in sorted(names)))))
    for node in graph.values():
        name = node["class_type"]
        if name == "PreviewImage":
            continue
        inputs = schemas[name].get(name, {}).get("input", {})
        required = set(inputs.get("required", {}))
        if not required <= set(node["inputs"]) <= required | set(inputs.get("optional", {})):
            raise BridgeError(503, "missing_node", "ตรวจ ComfyUI " + name)
    for name, key, value in (("UNETLoader", "unet_name", spec.checkpoint), ("CLIPLoader", "clip_name", ENCODER),
                             ("CLIPLoader", "type", "qwen_image"), ("VAELoader", "vae_name", VAE)):
        if value not in _model_options(schemas[name], name, key):
            raise BridgeError(503, "model_unavailable", "ตรวจไฟล์โมเดลทิวา " + value)
    return schemas


def video_graph(spec, *, prompt, negative, seed, seconds, width, height, image_name=None, filename_prefix="bridge/video"):
    if spec.id != WEHA or not image_name or not 1 <= seconds <= spec.max_seconds:
        raise BridgeError(422, "invalid_parameter", "เวหาต้องใช้ภาพเริ่มต้นและความยาว 1–6 วินาที")
    graph = {}
    def node(key, kind, **inputs):
        graph[str(key)] = {"class_type": kind, "inputs": inputs}
        return [str(key), 0]

    clip = node(1, "CLIPLoader", clip_name=spec.text_encoder, type="wan", device="default")
    vae = node(2, "VAELoader", vae_name=spec.vae)
    node(3, "WanImageToVideo", positive=node(4, "CLIPTextEncode", clip=clip, text=prompt),
         negative=node(5, "CLIPTextEncode", clip=clip, text=negative), vae=vae,
         start_image=node(6, "LoadImage", image=image_name), width=width, height=height,
         length=seconds*spec.fps+1, batch_size=1)
    # Pass the noisy latent between experts at the same point in the schedule.
    latent = ["3", 2]
    for first, name in ((True, spec.diffusion_model), (False, LOW)):
        unet = node(10 if first else 11, "UNETLoader", unet_name=name, weight_dtype="default")
        model = node(12 if first else 13, "ModelSamplingSD3", model=unet, shift=5.0)
        latent = node(8 if first else 9, "KSamplerAdvanced", model=model, positive=["3", 0], negative=["3", 1],
                      latent_image=latent, noise_seed=seed, steps=30, cfg=3.5, sampler_name="euler",
                      scheduler="simple", start_at_step=0 if first else 15, end_at_step=15 if first else 30,
                      add_noise="enable" if first else "disable", return_with_leftover_noise="enable" if first else "disable")
    frames = node(14, "VAEDecodeTiled", samples=latent, vae=vae, tile_size=512, overlap=64, temporal_size=32, temporal_overlap=8)
    video = node(15, "CreateVideo", images=frames, fps=spec.fps)
    node(16, "SaveVideo", video=video, filename_prefix=filename_prefix, format="mp4", codec="h264")
    return graph
