"""Plan b11000 CUDA residency immediately before launch, then check its log."""
import math
from pathlib import Path
import os
import sys

from bridge.mali_config import SINGLE_SLOT_CACHE, log_summary
from bridge.resource_manager import GIB, MIB, gpu_info, memory_info
from coder.preflight import PROFILES, NEXT, model_asset, next_needed

# Published architectures of the two pinned checkpoints. Both have 48 layers
# with 128-wide heads, K and V in f16. No changes to weights or KV precision.
KV_HEADS = {"qwen25-coder-14b": 8, "qwen3-coder-30b": 4}


def plan(name, context, free, ram, group=None):
    if name==NEXT:
        asset=model_asset(name,group)
        if free is None or free<next_needed(asset,context):
            raise ValueError("VRAM ว่างไม่พอให้ coder48 โหลดเต็ม GPU หลังเตรียมไฟล์")
        if ram is None or ram<4*GIB:
            raise ValueError("RAM ว่างไม่พอสำหรับ coder48")
        return ["--n-gpu-layers","all","--fit","off","--load-mode","none",
                "--lazy-mode","off","--override-tensor","^token_embd[.]weight$=CUDA0",
                "--flash-attn","auto"]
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


def verify(name, summary, full, allocated_mib=None, group=None):
    layers = summary.get("gpuLayers")
    total = summary.get("totalLayers")
    cuda = summary.get("cudaModelMiB")
    minimum = model_asset(name,group).size / MIB - 64
    # Never ignore affirmative evidence of a mismatch.
    if (layers is not None and layers <= 0 or cuda is not None and cuda <= 0 or
            full and (layers is not None and total is not None and layers != total or
                      cuda is not None and cuda < minimum)):
        raise ValueError("Coder โหลดน้ำหนักลง VRAM ไม่ครบตามแผน")
    if layers and total and cuda:
        print(f"Coder ใช้ GPU {layers}/{total} layers • CUDA0 {cuda:.0f} MiB")
        return
    # Some builds omit the load_tensors lines even after /health and /props
    # have passed. Measure the device before and after this exclusive launch.
    # Allocation includes KV and scratch: it does not prove every layer is on GPU.
    if allocated_mib is None or allocated_mib < (minimum if full else 1024):
        raise ValueError("ไม่พบหลักฐานการโหลด Coder ลง CUDA (log/VRAM)")
    print(f"Coder API พร้อม • VRAM เพิ่ม {allocated_mib:.0f} MiB • log ไม่ครบ จึงยังยืนยันจำนวนเลเยอร์ไม่ได้", file=sys.stderr)


if __name__ == "__main__":
    try:
        if sys.argv[1] == "check":
            before = float(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5] else None
            after = gpu_info("0").get("memoryFreeMiB") if before is not None else None
            verify(sys.argv[2], log_summary(Path(sys.argv[3])), sys.argv[4] == "all",
                   before - after if after is not None else None,
                   os.getenv("AICC_CODER_ASSET"))
        else:
            free = gpu_info("0").get("memoryFreeMiB")
            args = plan(sys.argv[1], int(sys.argv[2]), free, memory_info().get("availableBytes"),os.getenv("AICC_CODER_ASSET"))
            detail = "โหลดทั้งโมเดลลง GPU" if args[1] == "all" else "ใช้ GPU ก่อนและให้ llama.cpp จัดส่วนที่เกิน"
            print(f"Coder • VRAM ว่าง {free:.0f} MiB • {detail}", file=sys.stderr)
            print(*args, *SINGLE_SLOT_CACHE, sep="\n")
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
