"""Plan b11000 CUDA residency immediately before launch, then check its log."""
import math
from pathlib import Path
import sys

from bridge.mali_config import SINGLE_SLOT_CACHE, log_summary
from bridge.resource_manager import GIB, MIB, gpu_info, memory_info
from coder.preflight import PROFILES

# Published architectures of the two pinned checkpoints. Both have 48 layers
# with 128-wide heads, K and V in f16. No changes to weights or KV precision.
KV_HEADS = {"qwen25-coder-14b": 8, "qwen3-coder-30b": 4}


def plan(name, context, free, ram):
    if free is None or free < (12288 if name == "qwen25-coder-14b" else 22000):
        raise ValueError("VRAM ว่างไม่พอเปิด Coder รุ่นที่เลือก")
    kv = math.ceil(48 * KV_HEADS[name] * 128 * 2 * 2 * context / MIB)
    # Include graph/scratch space and driver headroom. On tight devices keep
    # llama.cpp's fitter free to place individual layers. b11000 cannot solve
    # layer splits when a tensor override has already been supplied.
    needed = math.ceil(PROFILES[name].size / MIB) + kv + 3072
    if ram is None or ram < 4 * GIB + max(0, needed - free) * MIB:
        raise ValueError("RAM ว่างไม่พอสำหรับ Coder และพื้นที่สำรอง")
    if free >= needed:
        return ["--n-gpu-layers", "all", "--fit", "off", "--load-mode", "none",
                "--lazy-mode", "off", "--override-tensor", "^token_embd[.]weight$=CUDA0"]
    return ["--n-gpu-layers", "auto", "--fit", "on", "--fit-target", "1024", "--fit-ctx", "4096"]


def verify(name, summary, full):
    layers = summary.get("gpuLayers", 0)
    cuda = summary.get("cudaModelMiB", 0)
    if not layers or not cuda:
        raise ValueError("ไม่พบหลักฐานการโหลด Coder ลง CUDA")
    # GGUF includes tokenizer metadata, so allow a small margin. Require both
    # the layer count and device buffer since input tensors are outside -ngl.
    if full and (layers != summary.get("totalLayers") or cuda < PROFILES[name].size / MIB - 64):
        raise ValueError("Coder โหลดน้ำหนักลง VRAM ไม่ครบตามแผน")
    print(f"Coder ใช้ GPU {layers}/{summary['totalLayers']} layers • CUDA0 {cuda:.0f} MiB")


if __name__ == "__main__":
    try:
        if sys.argv[1] == "check":
            verify(sys.argv[2], log_summary(Path(sys.argv[3])), sys.argv[4] == "all")
        else:
            free = gpu_info("0").get("memoryFreeMiB")
            args = plan(sys.argv[1], int(sys.argv[2]), free, memory_info().get("availableBytes"))
            detail = "โหลดทั้งโมเดลลง GPU" if args[1] == "all" else "ใช้ GPU ก่อนและให้ llama.cpp จัดส่วนที่เกิน"
            print(f"Coder • VRAM ว่าง {free:.0f} MiB • {detail}", file=sys.stderr)
            print(*args, *SINGLE_SLOT_CACHE, sep="\n")
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
