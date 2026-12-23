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
import global_volume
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
        if action != "--failed":
            mount = storage.mounts().get(Path(state.get("mountPath", "/")))
            if not mount or mount.readonly or mount.number != state.get("mountId"):
                raise RuntimeError("Global Volume หลุดก่อนเริ่มบริการ")
        storage.Report(root, **state).update(phase=action[2:])
        # Keep cached model files unless the operator explicitly requests removal.
        return
    reclaim = 0
    if env.get("AICC_REMOVE") and action in ("--plan", "--check", "--remove"):
        import remove_model
        reclaim = remove_model.cleanup(root, env["AICC_REMOVE"], profile, apply=action == "--remove")
        if action == "--remove" or profile == "remove":
            return
    if action == "--ports":
        image_install.check_ports(force=True)
        return
    assets = storage.catalog()
    if action == "--plan":
        sizes = {a.sha256: a.size for name in storage.selection(profile) for a in assets[name]}
        print(f"{profile} global {global_volume.VOLUME_ID} {sum(sizes.values())} bytes (plan only)")
        return
    if action == "--scan":
        legacy = [p for p, m in storage.mounts().items() if m.fs in {"nfs", "nfs4", "ceph", "fuse.juicefs"}]
        sources = storage.Sources(storage.folders(root, legacy), [a for rows in assets.values() for a in rows], verbose=True)
        for group, rows in assets.items():
            for a in rows:
                if path := sources.find(a):
                    print(group, path, a.size)
        if sources.errors:
            raise RuntimeError("อ่านบางโฟลเดอร์ไม่ได้ ตรวจสิทธิ์")
        return
    if (not root.is_absolute() or root.resolve() != root or len(root.parts) < 3 or
            any(m != Path("/") and (root.is_relative_to(m) or m.is_relative_to(root)) for m in storage.mounts())):
        raise ValueError("runtime ต้องอยู่บน container disk นอกทุก Volume")
    if action == "--runtime":
        state = json.loads(Path(env["AICC_STATUS"]).read_text())
        mount = storage.mounts().get(Path(state.get("mountPath", "/")))
        if (not mount or mount.number != state.get("mountId") or mount.readonly or
                state.get("volumeId") != global_volume.VOLUME_ID or not state.get("connected") or
                not set(storage.selection(profile)).issubset(state.get("verified", []))):
            raise RuntimeError("ไม่พบ Global Volume และผลตรวจไฟล์ของชุดนี้ เรียก install.sh ใหม่")
        return
    if action == "--stage" and profile.startswith("ff-"):
        if profile not in assets:
            raise ValueError("ไม่มี FaceFusion รุ่นนี้ใน catalog")
        root.mkdir(mode=0o700, exist_ok=True)
    volume = global_volume.connect(root)
    if action == "--probe":
        return
    report = storage.Report(root)
    if action in ("--volume", "--migrate"):
        store = storage.Store(root, volume, report, assets)
        if action == "--migrate":
            store.sources.roots = list(dict.fromkeys([*store.sources.roots, *storage.folders(volume.path)]))
        store.audit(migrate=action == "--migrate")
        return
    token = env.get("HF_TOKEN") or env.get("HUGGING_FACE_HUB_TOKEN", "")
    reserve = {"image": 10, "video": 10, "sulphur": 15, "combo": 15, "hyperswap": 12,
               "wan": 2, "qwen4": 12, "moderation": 2}.get(profile, 3 if profile.startswith("mali") else 6)
    if not 1 <= int(env.get("AICC_DOWNLOAD_WORKERS","4")) <= 8:
        raise ValueError("AICC_DOWNLOAD_WORKERS ต้องเป็น 1–8")
    if action == "--stage":
        storage.prepare(storage.Store(root, volume, report, assets), profile, reserve * 1024**3, token)
        report.update(phase="unverified")
        return
    models = storage.selection(profile)
    gpu, ram = gpu_info(), memory_info()
    if not gpu.get("memoryTotalMiB") or not ram.get("availableBytes"):
        raise RuntimeError("ตรวจ GPU, VRAM หรือ RAM ไม่ผ่าน")
    if profile == "sulphur" and (gpu["memoryTotalMiB"] < 45000 or ram["availableBytes"] < 48 * 1024**3):
        raise RuntimeError("Sulphur ทดลองต้องมี GPU 48 GB และ RAM ว่าง 48 GiB ขึ้นไป")
    print(gpu["name"], gpu["memoryTotalMiB"], "MiB VRAM", ram["availableBytes"], "bytes RAM ว่าง")
    if action == "--check":
        storage.check_capacity(root, models, assets, reserve * 1024**3, reclaim=reclaim)
        return
    if "image" in models:
        image_install.preflight()
    report.state.update(gpu=gpu["name"], vram=gpu["memoryTotalMiB"],
                        vramFree=gpu["memoryFreeMiB"], ramFree=ram["availableBytes"])
    price = float(env.get("GPU_HOURLY_RATE") or 0)
    if 0 < price and math.isfinite(price):
        report.state["gpuRate"] = price
    report.update(phase="setup", verified=[])
    progress = image_install.Progress()
    image_install.BRIDGE_PORT = int(action)
    with contextlib.nullcontext() if profile == "wan" else progress.serve():
        store = storage.Store(root, volume, report, assets)
        storage.prepare(store, profile, reserve * 1024**3, token)
    if profile == "wan":
        report.update(phase="unverified")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (OSError, RuntimeError, ValueError) as exc:
        if "AICC_STATUS" in os.environ:
            path = Path(os.environ["AICC_STATUS"])
            with contextlib.suppress(OSError, ValueError):
                state = json.loads(path.read_text()) if path.exists() else {}
                if sys.argv[1] in ("--probe", "--check", "--volume", "--migrate"):
                    state = {}
                storage.Report(Path(os.environ["AICC_LOCAL_ROOT"]), **state).update(
                    phase="failed", mode="global", connected=False, writable=False,
                    storageError="io" if isinstance(exc, OSError) else "check")
        sys.exit(f"ติดตั้งไม่ผ่าน — {exc}\n{global_volume.HELP}")
