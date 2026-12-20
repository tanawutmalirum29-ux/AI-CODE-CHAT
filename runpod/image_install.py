"""Orchestrate the image-only RunPod install. No pip packages needed to bootstrap."""
from __future__ import annotations

import contextlib
import errno
import hashlib
import json
import os
import re
import secrets
import shlex
import socket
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

HERE = Path(__file__).resolve().parent
ROOT = Path("/workspace")
STATE = ROOT / "runpod"
MODEL = "qwen-rapid-aio-nsfw-v23"
BRIDGE_PORT, COMFY_PORT = 8001, 8188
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
    config = re.sub(r"(?m)^IMAGE_PORT=.*$", f"IMAGE_PORT={BRIDGE_PORT}", config)
    if not re.search(r"(?m)^IMAGE_PORT=", config):
        config += f"\nIMAGE_PORT={BRIDGE_PORT}\n"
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
                data = json.dumps({"status": "installing", "comfyui": False, **state}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        class Server(HTTPServer):
            def get_request(self):
                request, address = super().get_request()
                request.settimeout(2)
                return request, address

        with Server(("0.0.0.0", BRIDGE_PORT), Handler) as server:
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
        if MODEL not in {m["id"] for m in catalog.get("data", [])}:
            raise RuntimeError("Bridge ไม่พบ Qwen v23 หรือโหนดไม่พร้อม")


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
        return any(arg.startswith(b"/workspace/") and arg.endswith(suffix) for arg in args)
    except (OSError, ValueError):
        return False


def ensure_idle():
    pod_runtime.check_idle(STATE, BRIDGE_PORT, COMFY_PORT, get)


def check_ports(force=False):
    for name, port in (("bridge", BRIDGE_PORT), ("comfyui", COMFY_PORT)):
        if running(name):
            continue
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(("0.0.0.0", port))
            except OSError as exc:
                if exc.errno != errno.EADDRINUSE:
                    raise
                if not force:
                    raise RuntimeError(f"พอร์ต {port} ถูกใช้งานและปิดการคืนพอร์ตอัตโนมัติไว้") from None
                from port_cleanup import release
                print(f"  ตรวจคิวและคืนพอร์ต {port} ใน Pod นี้")
                release(port, check_idle=ensure_idle)
                sock.bind(("0.0.0.0", port))


def preflight():
    if not (3, 11) <= sys.version_info[:2] <= (3, 12):
        raise RuntimeError("เลือก RunPod PyTorch template ที่ใช้ Python 3.11–3.12")
    sys.path.insert(0, str(HERE / "bridge"))
    from resource_manager import gpu_info, memory_info, probe_torch
    index = os.environ.get("GPU_INDEX", "0")
    gpu = gpu_info(index)
    ram = memory_info()
    torch = probe_torch(sys.executable, index)
    if not gpu.get("available") or not torch.get("cudaKernelReady") or not torch.get("fp8StorageAvailable"):
        raise RuntimeError("ตรวจ NVIDIA GPU / CUDA kernel / PyTorch FP8 ไม่ผ่าน ตรวจ driver และ PyTorch template")
    print(f"Python {sys.version.split()[0]} torch {torch['version']} CUDA {torch['cudaVersion']} "
          f"{gpu['name']} VRAM {gpu['memoryTotalMiB']} MiB (ว่าง {gpu['memoryFreeMiB']} MiB)")
    if gpu["memoryTotalMiB"] is None or gpu["memoryFreeMiB"] is None:
        raise RuntimeError("nvidia-smi ไม่รายงานปริมาณ VRAM")
    if gpu["memoryTotalMiB"] < 15000 or torch["computeCapability"][0] < 8:
        raise RuntimeError("โปรไฟล์นี้กำหนด NVIDIA Ampere ขึ้นไป VRAM ระดับ 16 GB ขึ้นไป")
    if not running("comfyui") and (gpu["memoryFreeMiB"] < 12000 or (ram["availableBytes"] or 0) < 24 * GIB):
        raise RuntimeError("ก่อนเปิด ComfyUI ต้องมี VRAM ว่าง 12000 MiB และ RAM ว่าง 24 GiB")
    return f"{sys.executable} {sys.version} {torch['version']} {torch['cudaVersion']} {index}"


def fingerprint(runtime):
    digest = hashlib.sha256(runtime.encode())
    for pattern in ("*.sh", "*.py", ".env", "bridge/*.py", "bridge/requirements.txt", "bridge/config/models.json"):
        for file in sorted(HERE.glob(pattern)):
            if not file.name.startswith("test_"):
                digest.update(file.read_bytes())
    return digest.hexdigest()


def select_bridge_port(fresh, force):
    # The public image API always uses 8001, including existing installations.
    check_ports(force=force)


def main():
    os.umask(0o077)
    pod = os.environ.get("RUNPOD_POD_ID", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{4,55}", pod):
        raise RuntimeError("ไม่พบ RUNPOD_POD_ID ที่ถูกต้อง ให้รันใน Terminal ของ RunPod")
    token = os.environ.pop("HF_TOKEN", "") or os.environ.get("HUGGING_FACE_HUB_TOKEN", "")
    os.environ.pop("HUGGING_FACE_HUB_TOKEN", None)
    if token and not re.fullmatch(r"[A-Za-z0-9_.-]+", token):
        raise RuntimeError("รูปแบบ HF_TOKEN ไม่ถูกต้อง ตรวจ RunPod Secrets")
    os.environ.update(IMAGE_BOOTSTRAP="1", PYTHON_BIN=sys.executable, ENV_FILE=str(HERE / ".env"))
    print("[2/6] ตรวจ GPU, CUDA, RAM, Volume และพอร์ต")
    target = ROOT / "ComfyUI/models/checkpoints" / weights.CHECKPOINT
    for folder in (STATE, ROOT / "venvs", ROOT / ".cache", target.parent):
        if not folder.resolve().is_relative_to(ROOT):
            raise RuntimeError("ตำแหน่งไฟล์อยู่นอก Network Volume")
    # Run migration from the freshly fetched installer, even if bootstrap was cached.
    import signal
    def legacy_processes():
        for proc in Path("/proc").iterdir():
            if not proc.name.isdigit():
                continue
            try:
                args = (proc / "cmdline").read_bytes().split(b"\0")
                if any(arg.startswith(b"/workspace/") and arg.endswith(b"/runpod/bridge/main.py") for arg in args):
                    yield int(proc.name)
            except OSError:
                continue
    for sig in (signal.SIGTERM, signal.SIGKILL):
        pids = list(legacy_processes())
        if not pids:
            break
        for pid in pids:
            print(f"  Stop old Bridge PID {pid}")
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
        time.sleep(3)
    if list(legacy_processes()):
        raise RuntimeError("Old local Bridge still running")
    active = running("comfyui") or running("bridge")
    fresh = pod_runtime.replacing(STATE, pod, active)
    # A cached bootstrap.sh still fetches the new installer before invoking it.
    select_bridge_port(fresh, force=os.environ.pop("RUNPOD_FORCE_PORTS", "1") == "1")
    if fresh:
        print("  พบ Pod ใหม่ ตรวจ Volume และเตรียมสร้างชุดรันภาพใหม่")
        ensure_idle()
    else:
        key = configure()
    # Use the same GPU index as setup.sh and start.sh, without sourcing shell here.
    config = HERE / (".env.example" if fresh else ".env")
    gpu_line = re.search(r"(?m)^GPU_INDEX=(.+)$", config.read_text())
    if gpu_line:
        os.environ["GPU_INDEX"] = gpu_line[1].strip().strip("\"'")
    runtime = preflight()
    stamp = STATE / "image-runtime.sha256"
    revision = None if fresh else fingerprint(runtime)
    part = target.with_suffix(target.suffix + ".part")
    remaining = weights.SIZE - min(weights.SIZE, max(weights.length(target), weights.length(part)))
    unchanged = not fresh and stamp.exists() and stamp.read_text() == revision
    weights.check_space(ROOT, remaining, (2 if unchanged else 10) * GIB)
    progress = Progress()
    # Validate live weights before making any changes to the running service.
    reuse = active and unchanged and weights.verified(target, progress)
    if active and not reuse:
        ensure_idle()
        subprocess.run(["bash", HERE / "stop.sh", "image"], check=True)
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
        print("[4/6] ตรวจและดาวน์โหลด Qwen Rapid AIO v23")
        if reuse:
            print("SHA-256 ตรง ใช้ checkpoint เดิม")
        else:
            weights.download(target, token, progress)
    print("[5/6] เปิดบริการและตรวจ API Key, โมเดล และ workflow")
    subprocess.run(["bash", HERE / "start.sh", "image"], check=True)
    ready(f"http://127.0.0.1:{BRIDGE_PORT}", key)
    atomic_write(stamp, revision)
    print("[6/6] ตรวจ RunPod HTTP Proxy")
    proxy = f"https://{pod}-{BRIDGE_PORT}.proxy.runpod.net"
    check_proxy(proxy)
    if os.environ.get("RUNPOD_COMBO") == "1":
        for base in (f"http://127.0.0.1:{BRIDGE_PORT}", proxy):
            catalog = get(base + "/v1/models", key)
            if "wut-friend" not in {m["id"] for m in catalog.get("data", [])}:
                raise RuntimeError("Combined Bridge does not list wut-friend")
        print("  Shared authenticated model catalog verified (image + wut-friend)")
    print(f"QR PNG  /workspace/RunPod-{BRIDGE_PORT}.png (10 min)\nRenew   bash /workspace/runpod/new-qr-{BRIDGE_PORT}.sh")
    print(f"พร้อมเชื่อม Studio\nPod ID  {pod}\nURL     {proxy}/v1\nโมเดล   {MODEL}\nAPI Key {key}")


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as error:
        sys.exit(f"ตรวจบริการไม่ผ่าน HTTP {error.code} ตรวจ Key, โหนด และ /workspace/logs")
    except (RuntimeError, subprocess.CalledProcessError, OSError, ValueError, sqlite3.Error) as error:
        sys.exit(f"ติดตั้งไม่ผ่าน — {error}")
