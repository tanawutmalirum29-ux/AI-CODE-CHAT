"""Select a candidate without modifying the template that provides the fallback."""
import os
from pathlib import Path
import platform
import re
import shutil
import sys


def version(value):
    if not re.fullmatch(r"\d+(?:\.\d+){1,3}", str(value)):
        return (0, 0)
    return tuple(map(int, str(value).split(".")))


def prefer_cu130(gpu, cuda, space_gib, existing=False):
    # CUDA 13.0 GA Linux driver, Turing+ kernels. Keep the image profile's
    # stricter model and VRAM requirements in image_install.preflight.
    return (version(cuda) < (13, 0) and version(gpu.get("computeCapability")) >= (7, 5)
            and version(gpu.get("driverVersion")) >= (580, 65, 6)
            and (existing or space_gib >= 20))


def choose(root, gpu_index):
    from resource_manager import gpu_info
    if os.getenv("AICC_TORCH") == "template" or platform.machine() != "x86_64" or sys.platform != "linux":
        return "template"
    installed = (root / "venvs/comfyui-cu130/.installed").is_file()
    cuda = os.environ.get("AICC_TEMPLATE_CUDA")
    if not cuda:
        import torch
        cuda = torch.version.cuda
    if prefer_cu130(gpu_info(gpu_index), cuda, shutil.disk_usage(root).free / 2**30, installed):
        return "cu130"
    return "template"


def validate(name, python, comfy, index):
    from resource_manager import startup_flags, startup_torch
    probe = startup_torch(python, index)
    print(f"ComfyUI {name} torch={probe.get('version')} cuda={probe.get('cudaVersion')} "
          f"SDPA={probe.get('sdpaReady')} GPU={probe.get('computeCapability')}", flush=True)
    if not (probe.get("cudaKernelReady") and probe.get("fp8StorageAvailable") and probe.get("sdpaReady")):
        raise SystemExit("CUDA, FP8 or SDPA probe failed")
    if name == "comfyui-cu130" and (version(probe["cudaVersion"]) != (13, 0) or
                                    probe["version"].split("+")[0] != "2.9.1"):
        raise SystemExit("unexpected torch build")
    flags = startup_flags(python, Path(comfy))
    if "--disable-all-custom-nodes" not in flags:
        raise SystemExit("ComfyUI launch parser probe failed")


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).parent / "bridge"))
    if sys.argv[1] == "choose":
        print(choose(Path(os.environ["AICC_LOCAL_ROOT"]), sys.argv[2]))
    else:
        validate(*sys.argv[1:])
