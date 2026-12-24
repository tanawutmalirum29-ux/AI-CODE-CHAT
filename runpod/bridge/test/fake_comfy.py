"""ComfyUI จำลอง (http.server บน 127.0.0.1) สำหรับทดสอบ — ไม่ใช่ ComfyUI จริง ไม่ได้รันโมเดลใด ๆ"""
from __future__ import annotations

import io
import json
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from PIL import Image


def png_bytes(color=(10, 120, 200), size=(64, 64)) -> bytes:
    buf = io.BytesIO(); Image.new("RGB", size, color).save(buf, format="PNG"); return buf.getvalue()


class FakeComfy:
    def __init__(self, checkpoints=("test-sdxl.safetensors", "tagged-fixture.safetensors"), combo_format=False):
        self.checkpoints = list(checkpoints)
        self.video_files = {
            "unet": ["wan2.2_ti2v_5B_fp16.safetensors"],
            "clip": ["umt5_xxl_fp8_e4m3fn_scaled.safetensors"],
            "vae": ["wan2.2_vae.safetensors"],
        }
        self.combo_format = combo_format
        self.unavailable_nodes: set[str] = set()
        self.mode = "ok"            # ok | hang | error | reject | down_object_info
        self.delay = 0.0           # หน่วงก่อนงานเสร็จ (วินาที)
        self.prompts: dict[str, dict] = {}
        self.clients: dict[str, str] = {}
        self.history_errors: dict[str, dict] = {}
        self.oom_remaining = 0
        self.ignore_cancel = False
        self.targeted_cancel = True
        self.video_prompts: set[str] = set()
        self.finish_at: dict[str, float] = {}
        self.uploads: dict[str, bytes] = {}
        self.running: list[str] = []
        self.cancelled: list[str] = []
        self.interrupted: list[str] = []
        self.free_calls: list[dict] = []
        self.video_bytes = b"\x00\x00\x00\x18ftypisom" + bytes(128)
        self.lock = threading.Lock()
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def _send(self, code, body, ctype="application/json"):
                if not isinstance(body, (bytes, bytearray)): body = json.dumps(body).encode()
                self.send_response(code); self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            def _body(self):
                return self.rfile.read(int(self.headers.get("Content-Length") or 0))
            def do_GET(self):
                u = urlparse(self.path); p = u.path
                if p == "/system_stats": return self._send(200, {"system": {}})
                node_match = re.fullmatch(r"/object_info/([A-Za-z0-9_]+)", p)
                if node_match:
                    node = node_match.group(1)
                    if node in fake.unavailable_nodes:
                        return self._send(404, {"error": "node not found"})
                    if node == "CheckpointLoaderSimple":
                        if fake.mode == "down_object_info":
                            return self._send(500, {"error": "x"})
                        names = fake.checkpoints
                        req = [["COMBO", {"options": names}] if fake.combo_format else [names, {}]][0]
                        return self._send(200, {node: {"input": {"required": {"ckpt_name": req}}}})
                    if node == "SaveImage":
                        return self._send(200, {node: {"input": {"required": {"images": ["IMAGE"], "filename_prefix": ["STRING", {"default": "ComfyUI"}]}}}})
                    video_schemas = {
                        "UNETLoader": ("unet_name", fake.video_files["unet"]),
                        "CLIPLoader": ("clip_name", fake.video_files["clip"]),
                        "VAELoader": ("vae_name", fake.video_files["vae"]),
                    }
                    if node in video_schemas:
                        field, names = video_schemas[node]
                        return self._send(200, {node: {"input": {"required": {
                            field: ["COMBO", {"options": names}]
                        }}}})
                    image_nodes = {
                        "KSampler": "model seed steps cfg sampler_name scheduler positive negative latent_image denoise",
                        "VAEDecode": "samples vae",
                        "LoadImage": "image",
                    }
                    if node in image_nodes:
                        return self._send(200, {node: {"input": {"required": {
                            k: [] for k in image_nodes[node].split()
                        }}}})
                    if node in {
                        "ModelSamplingSD3", "CLIPTextEncode", "Wan22ImageToVideoLatent",
                        "CreateVideo", "SaveVideo",
                    }:
                        return self._send(200, {node: {"input": {"required": {}}}})
                    schemas = {
                        "TextEncodeQwenImageEditPlus": {
                            "input": {
                                "required": {"clip": ["CLIP"], "prompt": ["STRING", {"multiline": True}]},
                                "optional": {"vae": ["VAE"], "image1": ["IMAGE"], "image2": ["IMAGE"], "target_size": ["INT", {"default": 896}]},
                            },
                            "output": ["CONDITIONING"],
                        },
                        "EmptySD3LatentImage": {
                            "input": {"required": {"width": ["INT"], "height": ["INT"], "batch_size": ["INT"]}},
                            "output": ["LATENT"],
                        },
                        "ConditioningZeroOut": {
                            "input": {"required": {"conditioning": ["CONDITIONING"]}},
                            "output": ["CONDITIONING"],
                        },
                    }
                    if node in schemas:
                        return self._send(200, {node: schemas[node]})
                if p == "/queue":
                    # The real executor removes completed prompts from its queue.
                    if fake.mode != "hang":
                        fake.running = [pid for pid in fake.running if time.monotonic() < fake.finish_at.get(pid, 0)]
                    return self._send(200, {"queue_running": [[0, pid, {}, {"client_id": fake.clients.get(pid)}, []] for pid in fake.running], "queue_pending": []})
                if p == "/history":
                    return self._send(200, {pid: {"prompt": [0, pid, fake.prompts[pid], {"client_id": fake.clients.get(pid)}, []]}
                                            for pid in fake.prompts if pid not in fake.running})
                m = re.match(r"^/history/([0-9a-f-]+)$", p)
                if m:
                    pid = m.group(1)
                    if pid not in fake.prompts or fake.mode == "hang": return self._send(200, {})
                    if time.monotonic() < fake.finish_at.get(pid, 0): return self._send(200, {})
                    if fake.mode == "error" or pid in fake.history_errors:
                        return self._send(200, {pid: {"status": {"status_str": "error", "completed": False, "messages": [["execution_error", fake.history_errors.get(pid, {})]]}, "outputs": {}}})
                    outputs = ({"11": {"images": [{"filename": f"{pid}.mp4", "subfolder": "", "type": "temp"}], "animated": [True]}}
                               if pid in fake.video_prompts else
                               {"8": {"images": [{"filename": f"{pid}.png", "subfolder": "", "type": "temp"}]}})
                    if "93" in fake.prompts[pid]:
                        outputs["8"]["images"].append({"filename": f"{pid}-2.png", "subfolder": "", "type": "temp"})
                    return self._send(200, {pid: {"status": {"status_str": "success", "completed": True}, "outputs": outputs}})
                if p == "/view":
                    q = parse_qs(u.query)
                    if q.get("type", [""])[0] != "temp": return self._send(404, b"no")
                    if q.get("filename", [""])[0].endswith(".mp4"):
                        return self._send(200, fake.video_bytes, "video/mp4")
                    return self._send(200, png_bytes(), "image/png")
                self._send(404, {"error": "not found"})
            def do_POST(self):
                p = urlparse(self.path).path; body = self._body()
                if p == "/prompt":
                    if fake.mode == "reject": return self._send(400, {"error": {"message": "invalid prompt: /secret/path/x"}, "node_errors": {}})
                    pid = str(uuid.uuid4())
                    with fake.lock:
                        posted = json.loads(body)
                        fake.prompts[pid] = posted["prompt"]; fake.finish_at[pid] = time.monotonic() + fake.delay
                        fake.clients[pid] = posted.get("client_id", "")
                        if fake.oom_remaining > 0:
                            fake.oom_remaining -= 1
                            fake.history_errors[pid] = {"exception_type": "torch.OutOfMemoryError", "exception_message": "CUDA out of memory"}
                        if any(node.get("class_type") == "SaveVideo" for node in fake.prompts[pid].values()):
                            fake.video_prompts.add(pid)
                        fake.running = [pid]
                    return self._send(200, {"prompt_id": pid, "number": 1, "node_errors": {}})
                if p == "/free":
                    fake.free_calls.append(json.loads(body or b"{}"))
                    return self._send(200, {})
                if p == "/upload/image":
                    m = re.search(rb'filename="([^"]+)"\r\nContent-Type: [^\r]+\r\n\r\n', body)
                    name = m.group(1).decode()
                    start = m.end(); end = body.rindex(b"\r\n--")
                    fake.uploads[name] = body[start:end]
                    return self._send(200, {"name": name, "subfolder": "", "type": "input"})
                cancel_match = re.fullmatch(r"/api/jobs/([0-9a-f-]+)/cancel", p)
                if cancel_match and fake.targeted_cancel:
                    pid = cancel_match.group(1)
                    if pid in fake.running:
                        fake.interrupted.append(pid)
                        if not fake.ignore_cancel:
                            fake.running.remove(pid)
                    return self._send(200, {"cancelled": True})
                if p == "/interrupt":
                    fake.interrupted.append(json.loads(body or b"{}").get("prompt_id", "")); fake.running = []
                    return self._send(200, {})
                if p == "/queue":
                    fake.cancelled += json.loads(body).get("delete", []); return self._send(200, {})
                self._send(404, {"error": "not found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start(); return self
    def __exit__(self, *a):
        self.server.shutdown(); self.server.server_close()
