"""Optional ComfyUI nodes shipped with the managed worker. No model downloads."""
import time

MIB = 1024**2
COMPONENTS = {"model": ("MODEL",), "clip": ("CLIP",), "vae": ("VAE",)}


def sizes(*parts):
    """Only count patchers reporting CUDA placement and known tensor sizes."""
    model = parts[0]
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


def preload(parts, headroom_mib):
    """Recheck tensor sizes and current CUDA space in Comfy, at execution time."""
    import comfy.model_management as mm
    if not parts:
        return None
    patches, total, loaded = parts
    need = sum(total) - sum(loaded)
    # Dynamic patchers manage pages themselves. Do not force ancillary
    # patchers for which we have no size estimate.
    if (not need or any(getattr(p, "is_dynamic", lambda: False)()
                        or getattr(p, "model_patches_models", lambda: [])() for p in patches)):
        return None
    reserve = getattr(mm, "extra_reserved_memory", lambda: 0)()
    headroom = max(headroom_mib * MIB, getattr(mm, "minimum_inference_memory", lambda: 0)())
    if mm.get_free_memory(patches[0].load_device) < need * 1.10 + headroom:
        return None
    started = time.perf_counter()
    # Comfy adds its own reserve to memory_required. The bridge already
    # included it in headroom. Keep native eviction available for later stages.
    mm.load_models_gpu(list(patches), memory_required=max(0, headroom - reserve), force_full_load=True)
    return round((time.perf_counter() - started) * 1000, 2)


def image_parts(model, clip, vae):
    return sizes(model, getattr(clip, "patcher", None), getattr(vae, "patcher", None))


class VideoLoad:
    """Run only after text encoding and latent preparation, before sampling."""
    RETURN_TYPES = ("MODEL",)
    CATEGORY = "AICC"
    FUNCTION = "prepare"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"model": ("MODEL",), "positive": ("CONDITIONING",),
                             "negative": ("CONDITIONING",), "latent": ("LATENT",),
                             "headroom_mib": ("INT", {"min": 2048, "max": 65536})}}

    def prepare(self, model, positive, negative, latent, headroom_mib):
        elapsed = preload(sizes(model), headroom_mib)
        if elapsed is None:
            return (model,)
        return {"ui": {"aicc_load_ms": [elapsed]}, "result": (model,)}


class PaintLoad:
    RETURN_TYPES = ("MODEL", "CLIP", "VAE")
    CATEGORY = "AICC"
    FUNCTION = "prepare"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {**COMPONENTS, "headroom_mib": ("INT", {"min": 2048, "max": 65536})}}

    def prepare(self, model, clip, vae, headroom_mib):
        result = (model, clip, vae)
        elapsed = preload(image_parts(*result), headroom_mib)
        if elapsed is None:
            return result
        return {"ui": {"aicc_load_ms": [elapsed]}, "result": result}


class PaintReport:
    RETURN_TYPES = ("IMAGE",)
    CATEGORY = "AICC"
    FUNCTION = "report"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {**COMPONENTS, "images": ("IMAGE",), "ticket": ("STRING",)}}

    def report(self, model, clip, vae, images, ticket):
        parts = image_parts(model, clip, vae)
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
                       "AICCFreshLatent": FreshLatent, "AICCVideoLoad": VideoLoad}
