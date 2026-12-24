"""Optional ComfyUI nodes shipped with the managed worker. No model downloads."""
import time

MIB = 1024**2
COMPONENTS = {"model": ("MODEL",), "clip": ("CLIP",), "vae": ("VAE",)}


def sizes(model, clip, vae):
    """Only count patchers reporting CUDA placement and known tensor sizes."""
    parts = [model, getattr(clip, "patcher", None), getattr(vae, "patcher", None)]
    if any(getattr(getattr(p, "load_device", None), "type", None) != "cuda" for p in parts):
        return None
    if not all(p.load_device == model.load_device for p in parts):
        return None
    try:
        total = [int(p.model_size()) for p in parts]
        loaded = [int(p.loaded_size()) for p in parts]
        if all(0 < t and 0 <= n <= t for n, t in zip(loaded, total)):
            return parts, total, loaded
    except (AttributeError, ValueError, TypeError, OverflowError):
        pass
    return None


class PaintLoad:
    RETURN_TYPES = ("MODEL", "CLIP", "VAE")
    CATEGORY = "AICC"
    FUNCTION = "prepare"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {**COMPONENTS, "headroom_mib": ("INT", {"min": 2048, "max": 65536})}}

    def prepare(self, model, clip, vae, headroom_mib):
        import comfy.model_management as mm
        parts = sizes(model, clip, vae)
        result = (model, clip, vae)
        if parts is None:
            return result
        patches, total, loaded = parts
        need = sum(total) - sum(loaded)
        # At this point checkpoint dtypes and patcher sizes are known. Allow
        # native partial loading if the weights expanded, or free VRAM changed.
        device = model.load_device
        if need and mm.get_free_memory(device) >= need * 1.10 + headroom_mib * MIB:
            started = time.perf_counter()
            mm.load_models_gpu(patches, memory_required=headroom_mib * MIB)
            return {"ui": {"aicc_load_ms": [round((time.perf_counter()-started)*1000, 2)]}, "result": result}
        return result


class PaintReport:
    RETURN_TYPES = ("IMAGE",)
    CATEGORY = "AICC"
    FUNCTION = "report"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {**COMPONENTS, "images": ("IMAGE",), "ticket": ("STRING",)}}

    def report(self, model, clip, vae, images, ticket):
        parts = sizes(model, clip, vae)
        if parts is None:
            return (images,)
        _, total, loaded = parts
        return {"ui": {"aicc_total": total, "aicc_loaded": loaded}, "result": (images,)}


class FreshLatent:
    """For controlled benchmarks only. Change the sampler dependency, never its input tensor."""
    RETURN_TYPES = ("LATENT",)
    CATEGORY = "AICC"
    FUNCTION = "forward"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"latent": ("LATENT",), "ticket": ("STRING",)}}

    def forward(self, latent, ticket):
        return (latent,)


NODE_CLASS_MAPPINGS = {"AICCPaintLoad": PaintLoad, "AICCPaintReport": PaintReport,
                       "AICCFreshLatent": FreshLatent}
