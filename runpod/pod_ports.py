"""Select one reachable HTTP service of this Pod before fetching any weights."""
import contextlib
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sys
import threading
import time

import port_cleanup


def note(message):
    print(message, file=sys.stderr, flush=True)


def port_number(raw):
    if not re.fullmatch(r"[1-9][0-9]{0,4}", str(raw)) or int(raw) > 65535:
        raise ValueError("พอร์ต HTTP ต้องเป็นเลข 1–65535")
    return int(raw)


def request(host, path, key=None):
    # Fixed HTTPS destinations. No env proxies, redirects, body logging or cookies.
    headers = {"Cache-Control": "no-store", "User-Agent": "AI-Code-Chat/1.0"}
    if key:
        headers["Authorization"] = "Bearer " + key
    with contextlib.closing(http.client.HTTPSConnection(host, timeout=5)) as conn:
        conn.request("GET", path, headers=headers)
        with conn.getresponse() as response:
            if response.status != 200:
                raise RuntimeError(f"HTTP {response.status}")
            return response.read(1024 * 1024 if key else 8192)


def exposed(pod, key):
    # GET /v2/pods/{id} also contains secrets. Only retain the HTTP port numbers.
    if not key:
        return None
    try:
        data = json.loads(request("api.runpod.io", "/v2/pods/" + pod, key))
        if not isinstance(data, dict) or data.get("id") != pod or not isinstance(data.get("ports"), list):
            raise ValueError
        return [port_number(item[:-5]) for item in data["ports"]
                if isinstance(item, str) and item.endswith("/http")]
    except (OSError, http.client.HTTPException, ValueError, RuntimeError):
        note("อ่านรายการพอร์ตจาก Runpod ไม่ได้ ตรวจพอร์ตสำรองโดยไม่ใช้คีย์")
        return None


def candidates(env):
    profile = env["AICC_PROFILE"]
    pod = env["RUNPOD_POD_ID"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{4,55}", pod):
        raise ValueError("RUNPOD_POD_ID ไม่ถูกต้อง")
    legacy = {"14": "STORY_PORT", "32": "STORY_PORT", "vl": "VISION_PORT",
              "image": "IMAGE_PORT", "video": "IMAGE_PORT", "combo": "IMAGE_PORT"}
    selected = env.get("AICC_PORT") or env.get("AICC_PUBLIC_PORT") or env.get(legacy.get(profile, ""))
    if selected:
        return [port_number(selected)]
    preferred = [8000, 8001] if profile in ("14", "32", "vl") else [8001, 8000]
    if env.get("AICC_HTTP_PORTS"):
        ports = [port_number(p.strip()) for p in env["AICC_HTTP_PORTS"].split(",")]
    else:
        ports = exposed(pod, env.get("RUNPOD_API_KEY"))
    if ports is None:
        return preferred
    return list(dict.fromkeys(p for p in [*preferred, *ports] if p in ports and p not in (22, 8888)))


def managed_port(state, marker, argument):
    """Identify a previous installation by its recorded process and listening socket."""
    try:
        pid = (state / marker).read_text().strip()
        if not pid.isdigit():
            return None
        proc = Path("/proc") / pid
        if argument not in (proc / "cmdline").read_bytes().split(b"\0"):
            return None
        if b"AICC_LOCAL_ROOT=" + bytes(state.parent) not in (proc / "environ").read_bytes().split(b"\0"):
            return None
        owned = port_cleanup.owned(proc, port_cleanup.sockets())
        if len(owned) == 1:
            return owned.pop()
    except OSError:
        pass
    return None


def current_services(state):
    return {
        "bridge": managed_port(state, "pids/bridge.child.pid", bytes(Path(__file__).resolve().parent / "bridge/main.py")),
        "comfy": managed_port(state, "pids/comfyui.child.pid", bytes(state.parent / "ComfyUI/main.py")),
        "chat": managed_port(state, "chat-gateway/server.pid", bytes(state / "chat-gateway/pod_chat.py")),
        "swap": managed_port(state, "hyperswap/server.pid", b"hyperswap_api:app"),
    }


def verify_route(pod, port, existing):
    host = f"{pod}-{port}.proxy.runpod.net"
    if port in existing:
        # Reinstall: never release a live service merely to try the proxy.
        health = json.loads(request(host, "/health"))
        if isinstance(health, dict) and health.get("status") == "ok" and (
                health.get("service") == "chat" or "comfyui" in health or health.get("model") == "hyperswap_1a_256"):
            return
        raise RuntimeError("ปลายทางไม่ตรงกับบริการเดิม")

    path = "/aicc-check/" + secrets.token_hex(16)
    expected = secrets.token_hex(24).encode()

    class Probe(BaseHTTPRequestHandler):
        timeout = 2

        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path != path:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(expected)))
            self.end_headers()
            self.wfile.write(expected)

    # Only answer the random probe. No credentials or model calls during discovery.
    with HTTPServer(("0.0.0.0", port), Probe) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            if request(host, path) != expected:
                raise RuntimeError("ปลายทางไม่ตรงกับ Pod")
        finally:
            server.shutdown()
            thread.join()


def choose(env):
    ports = candidates(env)
    current = current_services(Path(env["AICC_LOCAL_ROOT"]) / "runpod")
    existing = {current[name] for name in ("bridge", "chat", "swap")}
    for attempt in range(2):
        retry = []
        for port in ports:
            note(f"ตรวจ Runpod HTTP {port}")
            try:
                verify_route(env["RUNPOD_POD_ID"], port, existing)
                note(f"ใช้ HTTP {port} สำหรับ API และ QR")
                return port
            except (OSError, http.client.HTTPException, RuntimeError, ValueError) as exc:
                # Never include a remote response, headers or the key in diagnostics.
                reason = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
                if isinstance(exc, OSError) and exc.errno in (98, 13):
                    reason = "พอร์ตถูกใช้งานหรือไม่มีสิทธิ์เปิด"
                else:
                    retry.append(port)
                note(f"HTTP {port} ยังไม่พร้อม — {reason}")
        if not retry:
            break
        ports = retry
        if not attempt:
            time.sleep(1)
    raise RuntimeError("ไม่พบพอร์ต HTTP ที่เข้าถึงได้ ดู Connect → HTTP services แล้วใส่ AICC_PORT=เลขพอร์ต ก่อน bash")


def private_ports(public):
    # Bind both sockets together so backend ports never collide, including a
    # public 8188 or 8000. Never reclaim an unrelated listener.
    with socket.socket() as comfy, socket.socket() as ollama:
        try:
            comfy.bind(("127.0.0.1", 8188 if public != 8188 else 0))
        except OSError:
            comfy.bind(("127.0.0.1", 0))
        ollama.bind(("127.0.0.1", 0))
        ports = (comfy.getsockname()[1], ollama.getsockname()[1])
    if public in ports:
        return private_ports(public)
    return ports


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--private"]:
            print(*private_ports(port_number(os.environ["AICC_PUBLIC_PORT"])))
        else:
            print(choose(os.environ))
    except (ValueError, RuntimeError) as exc:
        sys.exit(str(exc))
