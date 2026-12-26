"""Hardware checks, asset staging, and a secret-free installation heartbeat."""
import contextlib
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sys
import math
import time

import image_install
import storage
import global_volume
from bridge.resource_manager import GIB, MIB, gpu_info, memory_info


def sulphur_memory(gpu, ram, assets, before_stop):
    # Keep room for host decoding, staging and cgroup pressure. Add the
    # estimated spill after reserving 16 GiB of VRAM for LTX/LoRA activations.
    # The shared audio/video checkpoint appears once in the asset catalog.
    if gpu["memoryTotalMiB"] < 45000:
        raise image_install.HardwareError("Sulphur ต้องมี VRAM รวมอย่างน้อย 45000 MiB")
    free = gpu["memoryTotalMiB"] if before_stop else gpu.get("memoryFreeMiB")
    available = ram.get("totalBytes") if before_stop else ram["availableBytes"]
    weight = sum(item.size for item in assets["sulphur"])
    required = 24 * GIB + max(0, math.ceil(weight * 1.1) - max(0, (free or 0) * MIB - 16 * GIB))
    if not free or not available or available < required:
        raise image_install.HardwareError(f"Sulphur ต้องมี RAM รองรับงานและส่วนเกินจาก GPU {required / GIB:.1f} GiB")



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
            global_volume.check_runtime(root, state)
        report = storage.Report(root, **state)
        report.update(phase=action[2:])
        if action == "--ready":
            elapsed = report.state["seconds"]
            print(f"[startup] API ready {elapsed}s • disk delta {report.state['diskDelta']:,} bytes "
                  f"• observed peak delta {report.state['observedPeakDelta']:,} • free {report.state['localFree']:,} bytes")
            if state.get("gpuRate"):
                print(f"[startup] GPU cost at configured rate {elapsed * state['gpuRate'] / 3600:.5f}")
        # Keep cached model files unless the operator explicitly requests removal.
        return
    reclaim = 0
    if profile == "movie-video" and action in ("--check", "--plan", "--stage") and (
            action == "--stage" or env.get("AICC_REMOVE") != "movie-image"):
        import remove_model
        if remove_model.plan(root, "movie-image", profile):
            raise ValueError("ยังมีทิวาบน Pod ตรวจภาพทั้งเรื่องแล้วใช้คำสั่งสลับชุดจาก Movie Studio")
    if env.get("AICC_REMOVE") and action in ("--plan", "--check", "--remove"):
        import remove_model
        reclaim = remove_model.cleanup(root, env["AICC_REMOVE"], profile, apply=action == "--remove")
        if action == "--remove" or profile == "remove":
            return
    if action == "--ports":
        image_install.check_ports()
        return
    assets = storage.catalog()
    if action == "--plan":
        sizes = {a.sha256: a.size for name in storage.selection(profile) for a in assets[name]}
        mode = global_volume.requested(env)
        label = mode
        if mode == "global":
            label += " " + env.get("AICC_GLOBAL_VOLUME_ID", "(ตาม Pod ยังไม่ตรวจ ID)")
        print(f"{profile} {label} {sum(sizes.values())} bytes (plan only)")
        return
    if action == "--scan":
        legacy = [] if global_volume.pod_disk_only(env) else [p for p, m in storage.mounts().items() if m.fs in global_volume.NETWORK_FS]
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
        global_volume.check_runtime(root, state)
        if not set(storage.selection(profile)).issubset(state.get("verified", [])):
            raise RuntimeError("ไม่พบผลตรวจไฟล์ของชุดนี้ เรียก install.sh ใหม่")
        if "image" in storage.selection(profile):
            print(storage.comfy_paths(root, state))
        return
    if action == "--stage" and profile.startswith("ff-"):
        if profile not in assets:
            raise ValueError("ไม่มี FaceFusion รุ่นนี้ใน catalog")
        root.mkdir(mode=0o700, exist_ok=True)
    maintenance = action in ("--volume", "--migrate")
    # Managed launches check storage before service takeover and again before transferring.
    # Never switch backends between those checks, even if the API now reports an empty list.
    preflight = action in ("--check", "--probe")
    pin = Path(env["AICC_STATUS"] + ".storage") if env.get("AICC_PIN_STORAGE") == "1" else None
    expected = json.loads(pin.read_text()) if pin and not preflight and not maintenance else None
    # The control-plane round trip and read-only device query are independent.
    probing = action == "--check" or action.isdecimal()
    with ThreadPoolExecutor(max_workers=1) as pool:
        sample = pool.submit(gpu_info) if probing else None
        volume = global_volume.connect(root, maintenance=maintenance, expected=expected)
    if pin and preflight:
        storage.atomic(pin, global_volume.binding(volume))
    if action == "--probe":
        return
    report = storage.Report(root, **global_volume.binding(volume))
    if maintenance:
        store = storage.Store(root, volume, report, assets)
        if action == "--migrate":
            store.sources.roots = list(dict.fromkeys([*store.sources.roots, *storage.folders(volume.path)]))
        store.audit(migrate=action == "--migrate")
        return
    token = env.get("HF_TOKEN") or env.get("HUGGING_FACE_HUB_TOKEN", "")
    reserve = {"image": 10, "video": 10, "sulphur": 15, "movie-image": 16, "movie-video": 16, "duo": 18, "hyperswap": 12,
               "wan": 2, "qwen4": 12, "moderation": 2}.get(profile, 6)
    if not 1 <= int(env.get("AICC_DOWNLOAD_WORKERS","4")) <= 8:
        raise ValueError("AICC_DOWNLOAD_WORKERS ต้องเป็น 1–8")
    if action == "--stage":
        storage.prepare(storage.Store(root, volume, report, assets), profile, reserve * 1024**3, token)
        report.update(phase="unverified")
        return
    models = storage.selection(profile)
    gpu, ram = sample.result() if sample else gpu_info(), memory_info()
    try:
        if profile == "duo":
            if action == "--check":
                image_install.duo_memory(gpu, ram, before_stop=True)
        else:
            if not gpu.get("memoryTotalMiB") or not ram.get("availableBytes"):
                raise image_install.HardwareError("ตรวจ GPU, VRAM หรือ RAM ไม่ผ่าน")
            if profile in ("movie-image", "movie-video"):
                available = ram.get("totalBytes") if action == "--check" else ram["availableBytes"]
                if gpu["memoryTotalMiB"] < 45000 or (available or 0) < 32 * GIB:
                    raise image_install.HardwareError("Movie Studio ต้องใช้ VRAM ระดับ 48 GB และ RAM อย่างน้อย 32 GiB")
            if profile == "sulphur":
                sulphur_memory(gpu, ram, assets, before_stop=action == "--check")
            print(gpu["name"], gpu["memoryTotalMiB"], "MiB VRAM", ram["availableBytes"], "bytes RAM ว่าง")
        if action != "--check" and "image" in models:
            image_install.preflight(gpu, ram)
    except image_install.HardwareError:
        # The volume probe succeeded. Do not tell the operator to change storage.
        report.update(phase="failed")
        raise
    if action == "--check":
        if global_volume.requested(env) != "ephemeral" and storage.direct_enabled(volume):
            # Only a disk budget hint. Admission still requires proof in Store.
            candidates = {a.sha256: a for group in models if group in storage.DIRECT_GROUPS for a in assets[group]}
            present = set()
            for path in volume.directory.iterdir():
                match = storage.NAME.fullmatch(path.name)
                if match and match[1] in candidates and int(match[2]) == candidates[match[1]].size:
                    if storage.http.length(path) == int(match[2]):
                        present.add(match[1])
            storage.check_capacity(root, models, assets, reserve * 1024**3, reclaim=reclaim,
                                   direct_digests=present, direct=True)
        else:
            storage.check_capacity(root, models, assets, reserve * 1024**3, reclaim=reclaim)
        return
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
    global_volume.force_pod_disk()
    if sys.argv[1] in ("--volume", "--migrate"):
        sys.exit("เลิกใช้การตรวจ/ย้าย Volume แล้ว ไม่แตะไฟล์เดิม")
    try:
        main(sys.argv[1])
    except image_install.HardwareError as exc:
        sys.exit(f"ติดตั้งไม่ผ่าน — {exc}")
    except (OSError, RuntimeError, ValueError) as exc:
        if "AICC_STATUS" in os.environ:
            path = Path(os.environ["AICC_STATUS"])
            with contextlib.suppress(OSError, ValueError):
                state = json.loads(path.read_text()) if path.exists() else {}
                if sys.argv[1] in ("--probe", "--check", "--volume", "--migrate"):
                    state = {}
                default = os.getenv("AICC_STORAGE") or "auto"
                if default == "local":
                    default = "ephemeral"
                if default == "auto" and sys.argv[1] in ("--volume", "--migrate"):
                    default = "global"
                storage.Report(Path(os.environ["AICC_LOCAL_ROOT"]), **state).update(
                    phase="failed", mode=state.get("mode", default), connected=False, writable=False,
                    storageError="io" if isinstance(exc, OSError) else "check")
        sys.exit(f"ติดตั้งไม่ผ่าน — {exc}\nตรวจพื้นที่ว่างของ Pod Disk (/opt/aicc) ไม่ใช้ Volume")
