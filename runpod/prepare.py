"""Hardware checks, asset staging, and a secret-free installation heartbeat."""
import contextlib
import json
import os
from pathlib import Path
import sys
import math
import time

import image_install
import storage
from bridge.resource_manager import gpu_info, memory_info


def main(action):
    env = os.environ
    root = Path(env["AICC_LOCAL_ROOT"])
    profile = env["AICC_PROFILE"]
    if action == "--monitor":
        image_install.BRIDGE_PORT = int(sys.argv[2])
        with image_install.Progress().serve():
            while os.getppid() == int(sys.argv[3]):
                time.sleep(.5)
        return
    if action in ("--ready", "--unverified", "--failed"):
        state = json.loads(Path(env["AICC_STATUS"]).read_text())
        storage.Report(root, **state).update(phase=action[2:])
        if action == "--ready" and profile in ("vl", "combo"):
            import remove_model
            try:
                remove_model.retire_vision(root)
            except (OSError, ValueError, KeyError, TypeError) as exc:
                print(f"ข้ามการลบไฟล์แชทภาพรุ่นเก่า ตรวจสอบไฟล์ใน Pod ก่อนลบเอง — {exc}")
        return
    reclaim = 0
    if env.get("AICC_REMOVE") and action in ("--plan", "--check", "--remove"):
        import remove_model
        reclaim = remove_model.cleanup(root, env["AICC_REMOVE"], profile, apply=action == "--remove")
        if action == "--remove" or profile == "remove":
            return
    table = storage.mounts()
    network_id = env.get("RUNPOD_VOLUME_ID", "")
    mode, volume = storage.detect(root, table, env.get("AICC_STORAGE", "auto"),
                                  env.get("AICC_VOLUME", ""), network_id)
    legacy = storage.import_mount(root, table, mode, volume, env.get("AICC_IMPORT_NETWORK", ""), network_id)
    if legacy:
        print(f"Network เดิม {legacy} อ่านเฉพาะไฟล์โมเดล")
    models = storage.selection(profile)
    assets = storage.catalog()
    sizes = {a.sha256: a.size for group in models for a in assets[group]}
    print(f"{profile} {mode} {volume or '-'} {sum(sizes.values())} bytes")
    if action == "--plan":
        return
    if action == "--ports":
        image_install.check_ports(force=True)
        return
    gpu, ram = gpu_info(), memory_info()
    if not gpu.get("memoryTotalMiB") or not ram.get("availableBytes"):
        raise RuntimeError("ตรวจ GPU, VRAM หรือ RAM ไม่ผ่าน")
    if profile == "sulphur" and (gpu["memoryTotalMiB"] < 45000 or ram["availableBytes"] < 48 * 1024**3):
        raise RuntimeError("Sulphur ทดลองต้องมี GPU 48 GB และ RAM ว่าง 48 GiB ขึ้นไป")
    print(gpu["name"], gpu["memoryTotalMiB"], "MiB VRAM", ram["availableBytes"], "bytes RAM ว่าง")
    writer = env.get("AICC_WRITER_POD") == env["RUNPOD_POD_ID"]
    other = int(env["AICC_OTHER_BYTES"]) if "AICC_OTHER_BYTES" in env else None
    token = env.get("HF_TOKEN") or env.get("HUGGING_FACE_HUB_TOKEN", "")
    reserve = {"image": 10, "video": 10, "sulphur": 15, "combo": 15, "hyperswap": 12, "wan": 2}.get(profile, 6)
    if other is not None and other < 0:
        raise ValueError("AICC_OTHER_BYTES ต้องไม่ติดลบ")
    if not 1 <= int(env.get("AICC_DOWNLOAD_WORKERS","4")) <= 8:
        raise ValueError("AICC_DOWNLOAD_WORKERS ต้องเป็น 1–8")
    if action == "--check":
        storage.check_capacity(root, models, assets, reserve * 1024**3, reclaim=reclaim)
        return
    if "image" in models:
        image_install.preflight()
    report = storage.Report(root, gpu=gpu["name"], vram=gpu["memoryTotalMiB"],
                            vramFree=gpu["memoryFreeMiB"], ramFree=ram["availableBytes"])
    price = float(env.get("GPU_HOURLY_RATE") or 0)
    if 0 < price and math.isfinite(price):
        report.state["gpuRate"] = price
    report.update(phase="setup", verified=[])
    progress = image_install.Progress()
    image_install.BRIDGE_PORT = int(action)
    with contextlib.nullcontext() if profile == "wan" else progress.serve():
        store = storage.Store(root, mode, volume, report, writer, other, legacy)
        storage.prepare(store, profile, reserve * 1024**3, token)
    if profile == "wan":
        report.update(phase="unverified")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (OSError, RuntimeError, ValueError) as exc:
        sys.exit(f"ติดตั้งไม่ผ่าน — {exc}")
