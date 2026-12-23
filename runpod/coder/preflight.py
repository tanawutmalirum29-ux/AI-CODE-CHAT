"""Pinned GGUF profiles. Keep model cache separate from job data and pairing."""
import json
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import storage

PROFILES = {name: storage.catalog()[name][0] for name in ("qwen3-coder-30b", "qwen25-coder-14b")}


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
    subprocess.run([sys.executable, str(storage.HERE / "prepare.py"), "--stage"],
                   env={**os.environ, "AICC_PROFILE": name}, check=True)
    target = storage.model_path(root.parent, PROFILES[name])
    (root/"config.json").write_text(json.dumps(dict(model=name,context=ctx,gpu=gpu,
        compute=compute.replace(".",""),file=str(target))))


if __name__=="__main__":
    prepare()
