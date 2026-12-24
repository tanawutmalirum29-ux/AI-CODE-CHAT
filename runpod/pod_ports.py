"""Select one reachable HTTP service of this Pod before fetching any weights."""
import contextlib
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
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
    legacy = {"image": "IMAGE_PORT", "video": "IMAGE_PORT", "sulphur": "IMAGE_PORT", "duo": "IMAGE_PORT"}
    selected = env.get("AICC_PORT") or env.get("AICC_PUBLIC_PORT") or env.get(legacy.get(profile, ""))
    if selected:
        return [port_number(selected)]
    preferred = [8001, 8000]
    if env.get("AICC_HTTP_PORTS"):
        ports = [port_number(p.strip()) for p in env["AICC_HTTP_PORTS"].split(",")]
    else:
        ports = exposed(pod, env.get("RUNPOD_API_KEY"))
    if ports is None:
        return preferred
    return list(dict.fromkeys(p for p in [*preferred, *ports] if p in ports and p not in (22, 8888)))


def verify_route(pod, port, reclaim=False):
    host = f"{pod}-{port}.proxy.runpod.net"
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

    # Even a fresh Pod's template can occupy its only exposed HTTP port.
    # Reclaim it before probing so the same install command works without manual cleanup.
    # Only answer the random probe. No credentials or model calls during discovery.
    with port_cleanup.acquire(port, lambda: HTTPServer(("0.0.0.0", port), Probe), reclaim=reclaim) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            if request(host, path) != expected:
                raise RuntimeError("ปลายทางไม่ตรงกับ Pod")
        finally:
            server.shutdown()
            thread.join()


def backup_ports(env):
    return {port_number(raw) for raw in env.get("AICC_BACKUP_PORTS", "").split(",") if raw}


def local_port(reserved):
    # A port already assigned to an API may not be reused by its backend.
    for _ in range(32):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        if port not in reserved:
            return port
    raise RuntimeError("เลือกพอร์ตภายในแยกจากพอร์ต HTTP ไม่ได้")


def choose(env):
    if env.get("AICC_SHARE") == "1":
        port = local_port(backup_ports(env))
        note(f"โหมดแชร์ ใช้พอร์ตภายใน Pod {port} สำหรับบริการในเครื่อง")
        return port
    ports = candidates(env)
    reclaim = env.get("AICC_RECLAIM_PORT") == "1"
    if reclaim and (not env.get("AICC_PORT") or ports[0] in (22, 8888)):
        raise ValueError("คืนพอร์ตได้เฉพาะ AICC_PORT ที่ระบุ ห้ามใช้ 22 หรือ 8888")
    for attempt in range(2):
        retry = []
        for port in ports:
            note(f"ตรวจ Runpod HTTP {port}")
            try:
                if reclaim:
                    verify_route(env["RUNPOD_POD_ID"], port, reclaim=True)
                else:
                    verify_route(env["RUNPOD_POD_ID"], port)
                note(f"ใช้ HTTP {port} สำหรับ API และ QR")
                return port
            except (OSError, http.client.HTTPException, RuntimeError, ValueError) as exc:
                # Never include a remote response, headers or the key in diagnostics.
                reason = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
                if isinstance(exc, PermissionError):
                    reason = "ไม่มีสิทธิ์เปิดพอร์ตหรือหยุดโปรเซสใน Pod"
                elif not isinstance(exc, port_cleanup.ProtectedListener):
                    retry.append(port)
                note(f"HTTP {port} ยังไม่พร้อม — {reason}")
        if not retry:
            break
        ports = retry
        if not attempt:
            time.sleep(1)
    raise RuntimeError("ไม่พบพอร์ต HTTP ที่เข้าถึงได้ ดู Connect → HTTP services แล้วใส่ AICC_PORT=เลขพอร์ต ก่อน bash")


def private_ports(public):
    # check_ports() reclaims 8188 before starting ComfyUI. Move it only
    # when we need that very port for the Bridge or the public QR endpoint.
    reserved = backup_ports(os.environ) | {public}
    comfy = local_port(reserved) if 8188 in reserved else 8188
    return comfy, local_port(reserved | {comfy})


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--backup-ports"]:
            print(",".join(str(p) for p in candidates(os.environ) if p not in (22, 8888)))
        elif sys.argv[1:] == ["--private"]:
            print(*private_ports(port_number(os.environ["AICC_PUBLIC_PORT"])))
        else:
            print(choose(os.environ))
    except (ValueError, RuntimeError) as exc:
        sys.exit(str(exc))
