"""Pinned GGUF profiles. Keep model cache separate from job data and pairing."""
import json
import math
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import storage

NEXT = "qwen3-coder-next-80b"
NEXT_FALLBACK = NEXT + "-ud-q3km"
MIB = 1024**2
PROFILES = {name: storage.catalog()[name][0] for name in ("qwen3-coder-30b", "qwen25-coder-14b", NEXT)}
NEXT_ASSETS = {name: storage.catalog()[name][0] for name in (NEXT, NEXT_FALLBACK)}


def next_context(value=None):
    value=str(value or "8192").lower()
    if value in ("8k","16k","32k"):
        value=str(int(value[:-1])*1024)
    if value not in ("8192","16384","32768"):
        raise ValueError("coder48 รองรับ Context 8K, 16K หรือ 32K")
    return int(value)


def next_needed(asset, ctx):
    # Qwen3-Next: 48 blocks, full attention every 4 blocks, two KV heads
    # of width 256 in f16. Reserve recurrent state plus compute/driver space.
    kv=math.ceil(12*2*256*2*2*ctx/MIB)
    return math.ceil(asset.size/MIB)+kv+256+5120


def next_asset(free, ctx, quant="auto"):
    if quant not in ("auto","q3_k_m","ud-q3_k_m"):
        raise ValueError("AICC_CODER_QUANT ต้องเป็น auto, q3_k_m หรือ ud-q3_k_m")
    choices=(NEXT,NEXT_FALLBACK) if quant=="auto" else (NEXT if quant=="q3_k_m" else NEXT_FALLBACK,)
    for group in choices:
        if free is not None and free>=next_needed(NEXT_ASSETS[group],ctx):
            return group
    raise ValueError("VRAM ว่างไม่พอสำหรับ coder48/Context นี้ ลด Context เป็น 8K หรือคืน VRAM ก่อนดาวน์โหลด")


def model_asset(name, group=None):
    group=group or name
    if name==NEXT and group in NEXT_ASSETS:
        return NEXT_ASSETS[group]
    if group!=name:
        raise ValueError("model/asset mismatch")
    return PROFILES[name]


def profile(free,choice="auto"):
    if choice not in ("auto","14","30","48"):
        raise ValueError("AICC_CODER must be auto, 14, 30 or 48")
    if choice=="48":
        ctx=next_context(os.getenv("AICC_CONTEXT"))
        next_asset(free,ctx,os.getenv("AICC_CODER_QUANT","auto"))
        return NEXT,ctx
    if free<12288 or (choice=="30" and free<22000):
        raise ValueError("VRAM ว่างไม่พอสำหรับรุ่นที่เลือก")
    if choice=="14" or free<22000:
        return "qwen25-coder-14b",32768 if free>=22000 else 8192
    return "qwen3-coder-30b",65536 if free>=44000 else 16384


def prepare():
    if os.environ.get("AICC_PLAN")=="1":
        for name,asset in ({**PROFILES,**NEXT_ASSETS}).items():
            print(name,asset.path,asset.size,asset.sha256)
        return
    root=Path(os.environ["AICC_LOCAL_ROOT"])/"coder"
    gpu,total,free,compute=map(str.strip,subprocess.check_output(
        ["nvidia-smi","--query-gpu=name,memory.total,memory.free,compute_cap","--format=csv,noheader,nounits","-i","0"],
        text=True).strip().split(","))
    choice=os.getenv("AICC_CODER","auto")
    if choice=="48" and int(total)<45000:
        raise ValueError("coder48 ต้องใช้ GPU ระดับ VRAM 48 GB")
    name,ctx=profile(int(free),choice)
    group=next_asset(int(free),ctx,os.getenv("AICC_CODER_QUANT","auto")) if name==NEXT else name
    asset=model_asset(name,group)
    if choice=="48" and group==NEXT_FALLBACK and os.getenv("AICC_CODER_QUANT","auto")=="auto":
        print("VRAM ว่างไม่พอสำหรับ Q3_K_M ตาม Context ที่เลือก • ใช้ UD-Q3_K_M ของโมเดล 80B เดิมก่อนดาวน์โหลด",flush=True)
    if float(compute)<8:
        raise ValueError("ต้องการ GPU Ampere หรือใหม่กว่า")
    print(f"{gpu} · VRAM {free}/{total} MiB · {name} · context {ctx} · {Path(asset.path).name} ({asset.size} bytes)")
    subprocess.run([sys.executable, str(storage.HERE / "prepare.py"), "--stage"],
                   env={**os.environ, "AICC_PROFILE": group}, check=True)
    target = storage.model_path(root.parent, asset)
    (root/"config.json").write_text(json.dumps(dict(model=name,asset=group,context=ctx,gpu=gpu,
        compute=compute.replace(".",""),file=str(target))))


if __name__=="__main__":
    try:
        prepare()
    except ValueError as exc:
        sys.exit(str(exc))
