"""Orchestrate the image-only RunPod install. No pip packages needed to bootstrap."""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import secrets
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import qwen_download as weights
import pod_runtime
import port_cleanup

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("AICC_LOCAL_ROOT", "/opt/aicc"))
STATE = ROOT / "runpod"
MOVIE_MODELS = {"movie-image": ("qwen-image-2512", "qwen-image-edit-2511"),
                "movie-video": ("wan-2.2-i2v-a14b",)}
MODEL = MOVIE_MODELS.get(os.getenv("AICC_PROFILE"), ("qwen-rapid-aio-nsfw-v23",))[0]
BRIDGE_PORT = int(os.environ.get("AICC_PUBLIC_PORT", "8001"))
COMFY_PORT = int(os.environ.get("AICC_COMFY_PORT", "8188"))
GIB = weights.GIB


def atomic_write(path, text):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        f.write(text)
    os.replace(f.name, path)


def configure(fresh=False):
    path = HERE / ".env"
    for candidate in (() if fresh else (path, ROOT / "AI-CODE-CHAT/runpod/.env")):
        if candidate.is_symlink():
            raise RuntimeError("ปฏิเสธ .env ที่เป็น symlink")
        if not candidate.is_file():
            continue
        config = candidate.read_text()
        keys = re.findall(r"(?m)^IMAGE_API_KEY=(.*)$", config)
        if len(keys) > 1:
            raise RuntimeError("พบ IMAGE_API_KEY ซ้ำใน .env")
        key = keys[0].strip().strip("\"'") if keys else ""
        if key and not key.startswith("REPLACE_"):
            if candidate == path:
                path.chmod(0o600)
            break
    else:
        key = os.environ.get("IMAGE_API_KEY") or "sk-" + secrets.token_urlsafe(36)
    if not re.fullmatch(r"[a-zA-Z0-9_.+/=-]{32,512}", key):
        raise RuntimeError("IMAGE_API_KEY ไม่ถูกต้อง ต้องยาวอย่างน้อย 32 ตัวอักษร")
    config = path.read_text() if path.exists() else (HERE / ".env.example").read_text()
    if not re.search(r"(?m)^IMAGE_API_KEY=", config):
        config += "\nIMAGE_API_KEY=\n"
    for name, port in (("IMAGE_PORT", BRIDGE_PORT), ("COMFYUI_PORT", COMFY_PORT)):
        config, count = re.subn(rf"(?m)^{name}=.*$", f"{name}={port}", config)
        if not count:
            config += f"\n{name}={port}\n"
    updated = re.sub(r"(?m)^IMAGE_API_KEY=.*$", "IMAGE_API_KEY=" + shlex.quote(key), config)
    if not path.exists() or path.read_text() != updated:
        atomic_write(path, updated)
    path.chmod(0o600)
    return key


class Progress:
    """No secrets or paths. Only active during setup, before Bridge owns its port."""
    def __init__(self):
        self.state = {"phase": "setup", "percent": 0}
        self.last = 0
        self.started = time.monotonic()

    def __call__(self, phase, position=0):
        percent = min(100, position * 100 // weights.SIZE)
        now = time.monotonic()
        if (self.state["phase"] == phase and now - self.last < 5
                and (percent == self.state["percent"] or percent % 5)):
            return
        self.last = now
        self.state = {"phase": phase, "percent": percent}
        print(f"  {phase} {percent}%")

    @contextlib.contextmanager
    def serve(self):
        progress = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path != "/health":
                    self.send_error(503)
                    return
                state = progress.state.copy()
                if state["phase"] == "setup":
                    state.pop("percent")
                    state["elapsed_seconds"] = int(time.monotonic() - progress.started)
                if os.environ.get("AICC_STATUS"):
                    from bridge.pod_pair import installation
                    state = installation().get("installation", {"phase": "failed"})
                data = json.dumps({"status": "installing", "comfyui": False, **state}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        class Server(HTTPServer):
            allow_reuse_address = True
            def get_request(self):
                request, address = super().get_request()
                request.settimeout(2)
                return request, address

        host = "0.0.0.0"
        with port_cleanup.acquire(BRIDGE_PORT, lambda: Server((host, BRIDGE_PORT), Handler)) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                yield
            finally:
                server.shutdown()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def get(url, key=None):
    local = url.startswith("http://127.0.0.1:")
    opener = urllib.request.build_opener(NoRedirect(), *([urllib.request.ProxyHandler({})] if local else []))
    req = urllib.request.Request(url, headers={"Cache-Control": "no-cache", "User-Agent": "AI-Code-Chat/1.0"})
    if key:
        req.add_unredirected_header("Authorization", "Bearer " + key)
    with opener.open(req, timeout=8) as response:
        return json.loads(response.read(1024 * 1024))


def ready(base, key=None):
    health = get(base + "/health")
    if health.get("status") != "ok" or health.get("comfyui") is not True:
        raise RuntimeError("Bridge ติดต่อ ComfyUI ไม่ได้")
    try:
        get(base + "/v1/models")
    except urllib.error.HTTPError as error:
        if error.code != 401:
            raise
    else:
        raise RuntimeError("Bridge ไม่ปฏิเสธคำขอที่ไม่มี Key")
    if key:
        catalog = get(base + "/v1/models", key)
        required = MOVIE_MODELS.get(os.getenv("AICC_PROFILE"))
        if required and set(required) != {m["id"] for m in catalog.get("data", [])}:
            raise RuntimeError("ตรวจไฟล์และโหนดของชุด Movie Studio " + str(required))
        if MODEL not in {m["id"] for m in catalog.get("data", [])}:
            raise RuntimeError("Bridge ไม่พบ Qwen v23 หรือโหนดไม่พร้อม")
        if os.environ.get("AICC_PROFILE") == "sulphur" and "sulphur-2-ltx-2.3" not in {m["id"] for m in catalog.get("data", [])}:
            raise RuntimeError("Bridge ไม่พบ Sulphur 2 หรือโหนด LTX AV ไม่พร้อม")
        if os.environ.get("AICC_PROFILE") == "duo" and "qwen4-prompt" not in {m["id"] for m in catalog.get("data", [])}:
            raise RuntimeError("Combined Bridge does not list qwen4-prompt")


def check_proxy(base):
    for attempt in range(12):
        try:
            ready(base)
            return
        except urllib.error.HTTPError as error:
            reason = f"HTTP {error.code}"
            error.close()
            if error.code == 403:
                raise RuntimeError("RunPod Proxy ตอบ HTTP 403 ตรวจสิทธิ์เข้าถึง Proxy และอัปเดต Bootstrap") from None
        except (OSError, ValueError, RuntimeError, AttributeError) as error:
            reason = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        print(f"  Proxy {attempt + 1}/12 — {reason}")
        if attempt < 11:
            time.sleep(3)
    raise RuntimeError(f"RunPod Proxy ติดต่อ Bridge ไม่ได้ ({reason}) ตรวจ HTTP Port {BRIDGE_PORT} และ Pod ID แล้วรันคำสั่งเดิม")


def running(name):
    try:
        pid = int((STATE / "pids" / (name + ".pid")).read_text())
        args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
        suffix = b"/runpod/bridge/main.py" if name == "bridge" else b"/ComfyUI/main.py"
        return any(arg.startswith(bytes(ROOT) + b"/") and arg.endswith(suffix) for arg in args)
    except (OSError, ValueError):
        return False


def ensure_idle():
    pod_runtime.check_idle(STATE, BRIDGE_PORT, COMFY_PORT, get)


def check_ports():
    for name, port in (("bridge", BRIDGE_PORT), ("comfyui", COMFY_PORT)):
        if not running(name):
            port_cleanup.ensure_free(port)


class HardwareError(RuntimeError):
    """A hardware check failed after the storage connection was verified."""


def duo_memory(gpu, ram, *, before_stop=False):
    from bridge.resource_manager import MALI_FREE_MIB

    # A RunPod A40 sold as 48 GB reports about 46,068 MiB. Capacity is
    # independent of the previous ComfyUI worker's live allocations.
    total, system = gpu.get("memoryTotalMiB"), ram.get("totalBytes")
    if not total or not system:
        raise HardwareError("อ่านขนาด VRAM หรือ RAM ของ Pod ไม่ได้")
    if total < 45000:
        raise HardwareError(f"มะลิ + พู่กัน ตรวจพบ VRAM {total:.0f} MiB ต้องมีอย่างน้อย 45000 MiB")
    if system < 32 * GIB:
        raise HardwareError(f"มะลิ + พู่กัน พบ RAM รวม {system/GIB:.2f} GiB ต้องมี RAM รวม 32 GiB")
    if before_stop:
        print(f"มะลิ + พู่กัน • {gpu['name']} VRAM {total:.0f} MiB • RAM รวม {system/GIB:.2f} GiB "
              "ตรวจหน่วยความจำว่างอีกครั้งหลังหยุดบริการเดิม")
        return
    # Only one model runs at a time. The vision and text inference checks
    # still have to pass, and the live Bridge checks pressure on each job.
    free, available = gpu.get("memoryFreeMiB"), ram.get("availableBytes")
    if free is None or available is None:
        raise HardwareError("อ่าน VRAM หรือ RAM ว่างหลังหยุดบริการเดิมไม่ได้")
    from bridge.mali_config import warm_server
    # The 34 GiB admission was already checked before starting this exact PID.
    required = 8192 if warm_server(ROOT) else MALI_FREE_MIB
    if free < required:
        raise HardwareError(f"VRAM ว่าง {free/1024:.2f} GiB ต้องว่างอย่างน้อย {required/1024:g} GiB "
                            "ก่อนเปิดมะลิ ตรวจโปรเซสที่ยังใช้ GPU ด้วย nvidia-smi")
    if available < 8 * GIB:
        raise HardwareError(f"RAM ว่าง {available/GIB:.2f} จาก {system/GIB:.2f} GiB "
                            "ต้องว่างอย่างน้อย 8 GiB หลังหยุดบริการเดิม")
    print(f"มะลิ + พู่กัน • VRAM ว่าง {free/1024:.2f} GiB • RAM ว่าง {available/GIB:.2f} GiB "
          "สลับโมเดลบน GPU ทีละตัว")


def preflight(gpu=None, ram=None):
    if not (3, 11) <= sys.version_info[:2] <= (3, 12):
        raise HardwareError("เลือก RunPod PyTorch template ที่ใช้ Python 3.11–3.12")
    sys.path.insert(0, str(HERE / "bridge"))
    from resource_manager import gpu_info, memory_info, startup_torch, image_admission_mib
    index = os.environ.get("GPU_INDEX", "0")
    if gpu is None:
        gpu = gpu_info(index)
    if ram is None:
        ram = memory_info()
    torch = startup_torch(sys.executable, index)
    if not gpu.get("available") or not torch.get("cudaKernelReady") or not torch.get("fp8StorageAvailable"):
        raise HardwareError("ตรวจ NVIDIA GPU / CUDA kernel / PyTorch FP8 ไม่ผ่าน ตรวจ driver และ PyTorch template")
    print(f"Python {sys.version.split()[0]} torch {torch['version']} CUDA {torch['cudaVersion']} "
          f"{gpu['name']} VRAM {gpu['memoryTotalMiB']} MiB (ว่าง {gpu['memoryFreeMiB']} MiB)")
    if gpu["memoryTotalMiB"] is None or gpu["memoryFreeMiB"] is None:
        raise HardwareError("nvidia-smi ไม่รายงานปริมาณ VRAM")
    image_only = os.environ.get("AICC_PROFILE") == "image"
    minimum = 45000 if os.getenv("AICC_PROFILE") in MOVIE_MODELS else 3800 if image_only else 15000
    if gpu["memoryTotalMiB"] < minimum or torch["computeCapability"][0] < 8:
        raise HardwareError(f"ใช้ NVIDIA Ampere ขึ้นไป VRAM อย่างน้อย {minimum} MiB")
    if os.environ.get("AICC_PROFILE") == "duo":
        duo_memory(gpu, ram)
    elif not running("comfyui"):
        free = gpu["memoryFreeMiB"]
        required = image_admission_mib(gpu["memoryTotalMiB"]) if image_only else 12000
        # Budget host memory for weights that cannot fit plus CPU decode and OS headroom.
        ram_need = max(12 * GIB, weights.SIZE - free * 1024**2 + 9 * GIB) if image_only else 24 * GIB
        if free < required or (ram["availableBytes"] or 0) < ram_need:
            raise HardwareError(f"ต้องมี VRAM ว่าง {required} MiB และ RAM ว่าง {ram_need/GIB:.1f} GiB")
        if gpu["memoryTotalMiB"] < 15000:
            print("โหมดทดลองสำหรับ VRAM ต่ำ ใช้ RAM ช่วยโหลดโมเดลบางส่วน")
    return f"{sys.executable} {sys.version} {torch['version']} {torch['cudaVersion']} {index}"


def fingerprint(runtime):
    digest = hashlib.sha256(runtime.encode())
    for pattern in ("*.sh", "*.py", ".env", "bridge/*.py", "bridge/requirements.txt", "bridge/config/models.json"):
        for file in sorted(HERE.glob(pattern)):
            if not file.name.startswith("test_"):
                digest.update(file.read_bytes())
    return digest.hexdigest()


def main():
    os.umask(0o077)
    pod = os.environ.get("RUNPOD_POD_ID", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{4,55}", pod):
        raise RuntimeError("ไม่พบ RUNPOD_POD_ID ที่ถูกต้อง ให้รันใน Terminal ของ RunPod")
    os.environ.update(IMAGE_BOOTSTRAP="1", PYTHON_BIN=sys.executable, ENV_FILE=str(HERE / ".env"))
    print("[2/6] ตรวจ GPU, CUDA, RAM, Volume และพอร์ต")
    import storage
    profile = os.getenv("AICC_PROFILE")
    required = storage.catalog()[profile] if profile in MOVIE_MODELS else [weights.image_asset()]
    target = storage.model_path(ROOT, required[0])
    for folder in (STATE, ROOT / "venvs", ROOT / ".cache", target.parent):
        if not folder.resolve().is_relative_to(ROOT):
            raise RuntimeError("ตำแหน่งไฟล์อยู่นอก ดิสก์ใน Pod")
    active = running("comfyui") or running("bridge")
    fresh = pod_runtime.replacing(STATE, pod, active)
    # A cached bootstrap.sh still fetches the new installer before invoking it.
    check_ports()
    if fresh:
        print("  พบ Pod ใหม่ ตรวจ Volume และเตรียมสร้างชุดรันภาพใหม่")
        ensure_idle()
    else:
        key = configure()
    # Use the same GPU index as setup.sh and start.sh, without sourcing shell here.
    config = HERE / (".env.example" if fresh else ".env")
    gpu_line = re.search(r"(?m)^GPU_INDEX=(.+)$", config.read_text())
    if gpu_line and os.environ.get("AICC_PROFILE") != "duo":
        os.environ["GPU_INDEX"] = gpu_line[1].strip().strip("\"'")
    runtime = preflight()
    stamp = STATE / "image-runtime.sha256"
    revision = None if fresh else fingerprint(runtime)
    if not os.environ.get("AICC_STATUS") or any(weights.length(storage.model_path(ROOT, a).resolve()) != a.size for a in required):
        raise RuntimeError("ใช้ runpod/install.sh เพื่อตรวจ SHA-256 ก่อนติดตั้ง")
    progress = Progress()
    if fresh:
        ensure_idle()
        pod_runtime.archive(STATE, HERE)
        key = configure(fresh=True)
        revision = fingerprint(runtime)
    os.environ.pop("IMAGE_API_KEY", None)
    # Mark a prepared runtime before pip/download so an interrupted retry resumes
    # in place instead of archiving another venv or rotating the key again.
    atomic_write(STATE / "image-pod-id", pod)
    with contextlib.nullcontext() if running("bridge") else progress.serve():
        print("[3/6] ตรวจ ComfyUI, โหนด Qwen และ Bridge")
        subprocess.run(["bash", HERE / "setup.sh"], check=True)
    print("[5/6] เปิดบริการและตรวจ API Key, โมเดล และ workflow")
    subprocess.run(["bash", HERE / "start.sh", "image"], check=True)
    ready(f"http://127.0.0.1:{BRIDGE_PORT}", key)
    atomic_write(stamp, revision)
    bases = [f"http://127.0.0.1:{BRIDGE_PORT}"]
    print("[6/6] ตรวจ RunPod HTTP Proxy")
    proxy = f"https://{pod}-{BRIDGE_PORT}.proxy.runpod.net"
    check_proxy(proxy)
    ready(proxy, key)
    bases.append(proxy)
    duo = os.environ.get("AICC_PROFILE") == "duo"
    if duo:
        chat = "qwen4-prompt"
        print(f"  Shared authenticated model catalog verified (image + {chat})")
    if os.environ.get("AICC_TEST_INFERENCE") == "1":
        python = ROOT / "venvs/bridge/bin/python"
        subprocess.run([python, HERE / "verify_media.py", os.environ["AICC_PROFILE"]],
                       env={**os.environ, "IMAGE_API_KEY": key}, check=True)
    print(f"พร้อมเชื่อม Studio\nPod ID  {pod}\nURL     {proxy}/v1\nโมเดล   {MODEL}\nAPI Key {key}")


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as error:
        sys.exit(f"ตรวจบริการไม่ผ่าน HTTP {error.code} ตรวจ Key, โหนด และ โฟลเดอร์ logs ใน Pod")
    except (RuntimeError, subprocess.CalledProcessError, OSError, ValueError, sqlite3.Error) as error:
        sys.exit(f"ติดตั้งไม่ผ่าน — {error}")
