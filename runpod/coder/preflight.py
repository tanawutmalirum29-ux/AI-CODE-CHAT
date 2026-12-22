"""Pinned GGUF profiles. Keep model cache separate from job data and pairing."""
import json
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from qwen_download import Asset, download

PROFILES={
    "qwen3-coder-30b":Asset("Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf",18556689568,
        "fadc3e5f8d42bf7e894a785b05082e47daee4df26680389817e2093056f088ad",
        "https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF/resolve/b17cb02dd882d5b6ab62fc777ad2995f19668350/Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf"),
    "qwen25-coder-14b":Asset("qwen2.5-coder-14b-instruct-q4_k_m.gguf",8988110272,
        "c1e659736d89ac1065fb495330fb824d94001974a4bfa78e7270e43476a8d940",
        "https://huggingface.co/Qwen/Qwen2.5-Coder-14B-Instruct-GGUF/resolve/d0a692ef765eefbf2fabb130b3cb2e8917e3d225/qwen2.5-coder-14b-instruct-q4_k_m.gguf")
}


def profile(free,choice="auto"):
    if choice not in ("auto","14","30"):
        raise ValueError("AICC_CODER must be auto, 14 or 30")
    if free<12288 or (choice=="30" and free<22000):
        raise ValueError("VRAM ว่างไม่พอสำหรับรุ่นที่เลือก")
    if choice=="14" or free<22000:
        return "qwen25-coder-14b",32768 if free>=22000 else 8192
    return "qwen3-coder-30b",65536 if free>=44000 else 16384


def prepare():
    if os.environ.get("AICC_PLAN")=="1":
        for name,asset in PROFILES.items():
            print(name,asset.path,asset.size,asset.sha256)
        return
    root=Path(os.environ["AICC_LOCAL_ROOT"])/"coder"
    gpu,total,free,compute=map(str.strip,subprocess.check_output(
        ["nvidia-smi","--query-gpu=name,memory.total,memory.free,compute_cap","--format=csv,noheader,nounits","-i","0"],
        text=True).strip().split(","))
    name,ctx=profile(int(free),os.getenv("AICC_CODER","auto"))
    if float(compute)<8:
        raise ValueError("ต้องการ GPU Ampere หรือใหม่กว่า")
    print(f"{gpu} · VRAM {free}/{total} MiB · {name} · context {ctx}")
    folder=root/"models"
    if os.getenv("AICC_CODER_VOLUME")=="1":
        folder=Path("/workspace/aicc-coder-models")
        if not Path("/workspace").is_mount() or folder.is_symlink():
            raise ValueError("ไม่ได้แนบ Volume ที่ /workspace")
    asset=PROFILES[name]
    target=folder/asset.path
    last=[None]
    def progress(phase,size):
        value=(phase,100*size//asset.size)
        if value!=last[0]:
            print(f"{phase} {value[1]}%",flush=True)
            last[0]=value
    download(target,"",progress,asset)
    (root/"config.json").write_text(json.dumps(dict(model=name,context=ctx,gpu=gpu,
        compute=compute.replace(".",""),file=str(target))))


if __name__=="__main__":
    prepare()
