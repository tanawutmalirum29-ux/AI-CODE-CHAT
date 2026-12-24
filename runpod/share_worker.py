"""Foreground, opt-in Runpod inference. Optional QR access is separate from the outbound job channel."""
import base64
import contextlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import signal
import sys
import threading
import time

sys.path.append(str(Path(__file__).resolve().parent / "bridge"))
from gpu_control import pod_job

SITE = "ai-code-chat.tanawutmalirum29.workers.dev"
ROUTE = "/api/runpod/share/worker"
MAX_RESULT = 8 * 1024 * 1024
IMAGE = "qwen-rapid-aio-nsfw-v23"
SWAP = "hyperswap_1a_256"
# Model names, paths and inference options are selected locally. No remote URLs, tools or file access.
MODELS = {
    "qwen4": {"chat": "qwen4-prompt", "vision": "qwen4-prompt"},
    "image": {"image": IMAGE},
    "duo": {"chat": "qwen4-prompt", "vision": "qwen4-prompt", "image": IMAGE},
    "video": {"image": IMAGE, "video": "wan-2.2-ti2v-5b"},
    "sulphur": {"image": IMAGE, "video": "sulphur-2-ltx-2.3"},
    "hyperswap": {"swap": SWAP},
    "coder14": {"code": "qwen25-coder-14b"},
    "coder30": {"code": "qwen3-coder-30b"},
    "coder48": {"code": "qwen3-coder-next-80b"},
}
UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")


class Unavailable(Exception):
    def __init__(self, status):
        self.status = status


def exchange(conn, path, key, data=None, mime="application/json", limit=4*1024*1024, job_key=None, options=None):
    if isinstance(data, dict):
        data = json.dumps(data, ensure_ascii=False).encode()
    headers = {"Content-Type": mime, "Authorization": "Bearer " + key, "Cache-Control": "no-store",
               "User-Agent": "AI-Code-Chat-Runpod/1.0"}
    if options:
        headers.update({"X-Mali-Mode": options[0], "X-Mali-Review": "1" if options[1] else "0"})
        if options[0] == "inpaint":
            headers["X-Fictional-Adult-Only"] = "1"
    if job_key:
        headers["Idempotency-Key"] = job_key
    with contextlib.closing(conn):
        conn.request("GET" if data is None else "POST", path, data, headers)
        with conn.getresponse() as response:
            if not 200 <= response.status < 300:
                raise Unavailable(response.status)
            raw = response.read(limit+1)
            if len(raw) > limit:
                raise ValueError("response too large")
            return raw


def multipart(fields, image=None, mask=None):
    boundary = secrets.token_hex(24)
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
             for k, v in fields.items()]
    if image is not None:
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="reference.jpg"\r\n'
                     'Content-Type: image/jpeg\r\n\r\n'.encode())
        parts.extend([image, b"\r\n"])
    if mask is not None:
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="mask"; filename="mask.png"\r\n'
                     'Content-Type: image/png\r\n\r\n'.encode())
        parts.extend([mask, b"\r\n"])
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), "multipart/form-data; boundary=" + boundary


def local_key(root, profile):
    if profile.startswith("coder"):
        path = root / "coder/local.key"
    elif profile == "hyperswap":
        path = root / "runpod/hyperswap/api.key"
    elif "image" in MODELS[profile]:
        path = Path(__file__).resolve().parent / ".env"
    else:
        path = root / "runpod/chat-gateway/api.key"
    if path.is_symlink() or not path.is_file():
        raise ValueError("missing local credential")
    value = path.read_text().strip()
    if path.name == ".env":
        entries = re.findall(r"(?m)^IMAGE_API_KEY=(.*)$", value)
        if len(entries) != 1:
            raise ValueError("invalid local configuration")
        value = entries[0].strip().strip("\"'")
    if not re.fullmatch(r"[A-Za-z0-9_.+/=-]{32,512}", value):
        raise ValueError("invalid local credential")
    return value


class LocalAPI:
    def __init__(self, profile, port, key):
        if profile not in MODELS or not 1 <= port <= 65535:
            raise ValueError("unsupported profile")
        self.profile, self.port, self.key = profile, port, key
        self.stage = None
        self.chat_jobs = False
        self.cancelled = threading.Event()
        self.cancel_confirmed = False
        self.expected = set(MODELS[profile].values())
        self.model = next(iter(MODELS[profile].values()))

    def request(self, path, data=None, *, mime="application/json", timeout=15, raw=False, job_key=None, options=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        reply = exchange(conn, "/v1" + path, self.key, data, mime, MAX_RESULT if raw else 12*1024*1024, job_key, options)
        return reply if raw else json.loads(reply)

    def check(self):
        rows = self.request("/models")["data"]
        if not self.expected.issubset({m["id"] for m in rows}):
            raise ValueError("model unavailable")
        self.chat_jobs = self.profile in ("duo","qwen4") and any(
            row["id"] == self.model and "chat_jobs_v1" in row.get("capabilities", []) for row in rows)
        return rows

    def video(self, prompt, model):
        fields = {"model": model, "prompt": prompt, "seconds": "2", "size": "640x640"}
        data, mime = multipart(fields)
        response = self.request("/videos", data, mime=mime, timeout=90)
        if not UUID.fullmatch(response["id"]):
            raise ValueError("invalid video id")
        path = "/videos/" + response["id"]
        deadline = time.monotonic() + 1650
        while response["status"] != "completed":
            if self.cancelled.is_set() or time.monotonic() > deadline:
                self.request(path + "/cancel", {})
                raise ValueError("cancel requested")
            if response["status"] in ("failed", "cancelled"):
                raise ValueError("video failed")
            time.sleep(4)
            response = self.request(path)
        return self.request(path + "/content", raw=True, timeout=60)

    def paint(self, prompt, job, turn=False, reference=None, options=None, mask=None):
        if not UUID.fullmatch(job):
            raise ValueError("invalid job identifier")
        self.stage = "queued"
        if self.profile == "image":
            route = "/images/jobs/edits"
        else:
            route = "/images/jobs/mali/turn" if turn else "/images/jobs/mali"
        if options:
            if not turn or options[0] not in ("auto", "chat", "prompt", "direct", "expand", "focus", "inpaint") or type(options[1]) is not bool:
                raise ValueError("invalid paint mode")
            route = "/images/jobs/mali/choose"
        fields = {"model": IMAGE, "prompt": prompt, "size": "1024x1024"}
        if reference is not None:
            fields["size"] = "auto"
            data, mime = multipart(fields, base64.b64decode(reference.split(",", 1)[1], validate=True), mask)
            response = self.request(route, data, mime=mime, job_key="share-" + job, **({"options": options} if options else {}))
        else:
            response = self.request(route, fields, job_key="share-" + job, **({"options": options} if options else {}))
        if not UUID.fullmatch(response["id"]):
            raise ValueError("invalid image id")
        path = "/images/jobs/" + response["id"]
        deadline = time.monotonic() + 1700
        while response["status"] != "completed":
            if self.cancelled.is_set() or time.monotonic() > deadline:
                state = self.request(path + "/cancel", {})
                for _ in range(12):
                    if state["status"] in ("failed", "cancelled", "completed"):
                        break
                    time.sleep(1)
                    state = self.request(path)
                self.cancel_confirmed = state["status"] == "cancelled" and not state.get("cleanup_pending")
                raise ValueError("cancel requested")
            if response["status"] in ("failed", "cancelled"):
                raise ValueError("image failed")
            self.stage = response.get("stage")
            time.sleep(2)
            response = self.request(path)
        if self.profile == "image":
            return self.request(path + "/content/0", raw=True, timeout=60)
        # An answer without a tool call has only a header, never an image download.
        text_only = turn and response.get("image_count") == 0
        meta = {"reply": response["reply"]} if text_only else {k: response.get(k) for k in ("expanded", "report")}
        header = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode()
        if len(header) > 32768:
            raise ValueError("image report too large")
        return header + b"\n" + (b"" if text_only else self.request(path + "/content/0", raw=True, timeout=60))

    def chat_job(self, body, key):
        """Poll and reattach to the same job, never repeat a POST."""
        self.stage = "queued"
        result = self.request("/chat/jobs", body, job_key=key)
        if not UUID.fullmatch(result["id"]):
            raise ValueError("bad local id")
        path = "/chat/jobs/" + result["id"]
        failures = 0
        while True:
            if self.cancelled.is_set():
                conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
                with contextlib.closing(conn):
                    conn.request("DELETE", "/v1"+path, headers={"Authorization":"Bearer "+self.key})
                    with conn.getresponse() as response:
                        self.cancel_confirmed = json.load(response).get("status") == "cancelled"
                raise ValueError("cancelled")
            try:
                self.stage = self.request(path)["status"]
                if self.stage == "completed":
                    raw = self.request(path + "/events/0", raw=True)
                    break
                if self.stage in ("failed", "cancelled"):
                    raise ValueError("local inference failed")
                failures = 0
            except (OSError, http.client.HTTPException):
                failures += 1
                if failures > 3:
                    raise
            self.cancelled.wait(.5)
        text, reason, done = [], None, False
        for line in raw.splitlines():
            if not line.startswith(b"data:"):
                continue
            if line[5:].strip() == b"[DONE]":
                done = True
                break
            frame = json.loads(line[5:])
            if frame.get("error"):
                raise ValueError("model error")
            for choice in frame.get("choices", []):
                text.append((choice.get("delta") or {}).get("content") or "")
                reason = choice.get("finish_reason") or reason
        if not done or not text:
            raise ValueError("incomplete result")
        return {"message":{"content":"".join(text)},"finish_reason":reason}

    def answer(self, task, body):
        # Text only. Never relay arbitrary messages, tools or repository state.
        original = body["messages"][0]
        output = ""
        for part in range(4):
            if self.cancelled.is_set():
                raise ValueError("cancelled")
            if self.chat_jobs:
                choice = self.chat_job(body, f'share-{task["id"]}-{part}')
            else:
                self.stage = "waiting_first"
                choice = self.request("/chat/completions", body, timeout=300)["choices"][0]
            text = choice["message"]["content"]
            if not isinstance(text, str) or not text or output.endswith(text):
                raise ValueError("no progress")
            if part:
                for n in range(min(len(text), len(output), 1600), 31, -1):
                    if output.endswith(text[:n]):
                        text = text[n:]
                        break
            output += text
            if len(output.encode()) > 128*1024:
                raise ValueError("result too large")
            if choice.get("finish_reason") in (None, "stop"):
                return output.encode()
            if choice.get("finish_reason") != "length":
                break
            self.stage = "continuing"
            body = {**body, "messages":[original, {"role":"assistant","content":output[-1600:]},
                     {"role":"user","content":"Continue exactly from the last character. Do not repeat previous content."}]}
        raise ValueError("response incomplete")

    def infer(self, task):
        kind = task["kind"]
        model = MODELS[self.profile][kind]
        images = task.get("images", [])
        prompt = task["prompt"]
        turn, reference = task.get("maliTurn") is True, task.get("useReference") is True
        direct = kind == "image" and self.profile == "image"
        if (turn and (kind != "image" or self.profile != "duo")) or (reference and not (turn or direct)):
            raise ValueError("invalid image turn")
        mode, mask = task.get("mode"), task.get("mask")
        if mode in ("focus", "inpaint") and not (turn and reference):
            raise ValueError("missing focus reference")
        if mode == "inpaint":
            if (task.get("fictionalAdultOnly") is not True or not isinstance(mask, str) or len(mask) > 1400000
                    or not re.fullmatch(r"data:image/png;base64,iVBORw0KGgo[a-zA-Z0-9+/]*={0,2}", mask)):
                raise ValueError("invalid focus mask")
            mask = base64.b64decode(mask.split(",", 1)[1], validate=True)
        elif mask is not None:
            raise ValueError("unexpected mask")
        count = 1 if reference else {"vision": 1, "swap": 2}.get(kind, 0)
        if (not isinstance(prompt, str) or len(prompt) > 6000 or not isinstance(images, list) or len(images) != count
                or not all(isinstance(x, str) and len(x) <= 1400000 and
                           re.fullmatch(r"data:image/jpeg;base64,/9j/[a-zA-Z0-9+/]*={0,2}", x) for x in images)):
            raise ValueError("invalid input")
        if kind in ("chat", "code", "vision"):
            content = prompt
            if kind == "vision":
                content = [{"type":"text","text":prompt},{"type":"image_url","image_url":{"url":images[0]}}]
            body = {"model":model, "messages":[{"role":"user","content":content}], "stream":False, "max_tokens":2048}
            with pod_job():
                return self.answer(task, body)
        if kind == "video":
            return self.video(prompt, model)
        if kind == "image":
            if self.profile == "duo" or reference:
                options = (task["mode"], task.get("review")) if "mode" in task else None
                return self.paint(prompt, task["id"], turn, images[0] if reference else None, options, mask)
            reply = self.request("/images/generations", {"model":model,"prompt":prompt,"size":"768x768"}, timeout=1200)
        elif kind == "swap" and task.get("faceConsent") is True:
            reply = self.request("/images/face-swap", {"model":model,"consent":True,"source_image":images[0],
                                                       "target_image":images[1]}, timeout=400)
        else:
            raise ValueError("not allowed")
        return base64.b64decode(reply["data"][0]["b64_json"], validate=True)


class Session:
    def __init__(self, api):
        self.api = api
        self.token = secrets.token_urlsafe(32)
        self.stopped = False

    def send(self, action, **data):
        path = ROUTE
        body = {"action":action, **data}
        mime = "application/json"
        if action == "result":
            path += "/result/" + data["id"]
            body, mime = data["result"], "application/octet-stream"
        conn = http.client.HTTPSConnection(SITE, timeout=5 if action == "leave" else 45)
        return json.loads(exchange(conn, path, self.token, body, mime))

    def work(self, task):
        job = task["id"]
        if not UUID.fullmatch(job):
            raise ValueError("invalid job identifier")
        self.api.cancelled = threading.Event()
        self.api.cancel_confirmed = False
        done = threading.Event()
        output = []

        def infer():
            try:
                result = self.api.infer(task)
                if 0 < len(result) <= MAX_RESULT:
                    output.append(result)
            except Exception:
                # Never expose upstream responses, prompts or credentials in logs or failures.
                pass
            finally:
                done.set()

        print("รับงาน", job[:8], flush=True)
        threading.Thread(target=infer, daemon=True).start()
        painting = (self.api.profile == "duo" and task.get("kind") == "image") or task.get("kind") in ("chat","code","vision")
        while not done.wait(4 if painting else 15):
            try:
                ack = self.send("beat", id=job, **({"stage": self.api.stage} if painting else {}))
                if ack.get("action") == "cancel":
                    self.api.cancelled.set()
            except Unavailable as exc:
                if exc.status in (403, 409, 410):
                    self.api.cancelled.set()
                if exc.status == 403:
                    raise
                if exc.status in (409,410):
                    # Do not take another job while the local server may still be busy.
                    done.wait()
                    return
            except (OSError, http.client.HTTPException):
                continue
        if output:
            # Only retry a busy upload slot. Never repeat inference on an uncertain delivery.
            for attempt in range(4):
                try:
                    reply = self.send("result", id=job, result=output[0])
                    if reply.get("action") != "ok":
                        raise ValueError("result was not acknowledged")
                    print("เว็บรับผลแล้ว", job[:8], flush=True)
                    return
                except Unavailable as exc:
                    if exc.status in (409, 422):
                        print("เว็บไม่รับผลลัพธ์", job[:8], flush=True)
                        return
                    if exc.status == 413:
                        break
                    if exc.status != 429:
                        raise
                    time.sleep(2**attempt)
        self.send("fail", id=job, **({"cancelled": True} if self.api.cancel_confirmed else {}))
        print("ประมวลผลไม่ผ่าน", job[:8], flush=True)

    def run(self):
        joined = False
        failures = 0
        try:
            while not self.stopped:
                try:
                    models = self.api.check()
                    if not joined:
                        features = {"imageEdit": True} if self.api.profile == "image" else {}
                        if self.api.chat_jobs is True:
                            features["chatJobs"] = True
                        if self.api.profile == "duo" and any("mali_turn" in m.get("capabilities", []) for m in models):
                            features["maliTurn"] = True
                            if any("paint_options" in m.get("capabilities", []) for m in models):
                                features["paintOptions"] = True
                                if any("duo_focus_v1" in m.get("capabilities", []) for m in models):
                                    features["duoFocus"] = True
                        reply = self.send("join", profile=self.api.profile, consent=True, **features)
                        if reply.get("action") != "joined" or not UUID.fullmatch(reply["id"]):
                            raise ValueError("unexpected reply")
                        joined = True
                        if os.getenv("AICC_STARTED", "").isdigit():
                            print(f"[startup] Share ready {int(time.time()) - int(os.environ['AICC_STARTED'])}s", flush=True)
                        print(f"แชร์ {self.api.profile} กับ {SITE} แล้ว • เครื่อง {reply['id'][:8]} • กด Ctrl+C เพื่อหยุดแชร์",flush=True)
                    task = self.send("poll")
                    if task["action"] == "stop":
                        break
                    if task["action"] == "expired":
                        joined = False
                        continue
                    if task["action"] == "run":
                        self.work(task)
                    elif task["action"] != "wait":
                        raise ValueError("unexpected reply")
                    failures = 0
                    continue
                except Unavailable as exc:
                    if exc.status in (401,403):
                        if exc.status == 401 or not joined:
                            raise RuntimeError("sharing authorization failed") from exc
                        print("สิทธิ์แชร์สิ้นสุดแล้ว", flush=True)
                        break
                    if exc.status == 410:
                        joined = False
                except (OSError, http.client.HTTPException):
                    pass
                failures += 1
                if failures >= 8:
                    raise RuntimeError("share offline")
                print("ยังติดต่อเว็บหรือ API ใน Pod ไม่ได้ กำลังตรวจซ้ำ", flush=True)
                time.sleep(min(2**failures,30))
        finally:
            if joined:
                with contextlib.suppress(Exception):
                    self.send("leave")


def main():
    if os.environ.get("AICC_SHARE") != "1" or not os.environ.get("RUNPOD_POD_ID"):
        raise ValueError("explicit sharing on Runpod required")
    profile, port = sys.argv[1], int(sys.argv[2])
    root = Path(os.environ["AICC_LOCAL_ROOT"])
    api = LocalAPI(profile, port, local_key(root, profile))
    # Repeated shutdown signals must not interrupt leave() or QR cleanup.
    stopping = False
    def stop(*_):
        nonlocal stopping
        if not stopping:
            stopping = True
            raise KeyboardInterrupt
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    print(f"กำลังแชร์ GPU ให้ {SITE} • เจ้าของ Pod จ่ายค่าเช่า • กด Ctrl+C เพื่อหยุดแชร์", flush=True)
    with contextlib.ExitStack() as stack:
        active = None
        if os.environ.get("AICC_BACKUP") == "1":
            try:
                from share_backup import backup
                active = stack.enter_context(backup(api, root))
            except Exception as exc:
                print(f"เตรียม QR สำรองไม่ได้ ({type(exc).__name__}) จะลองเชื่อมเว็บอัตโนมัติต่อ", flush=True)
        try:
            Session(api).run()
        except Exception:
            if not active:
                raise
            # A registration outage must not take down the already verified
            # manual endpoint. Explicit stop/disconnect still closes both.
            print("เชื่อมเว็บอัตโนมัติไม่ได้ ใช้ QR หรือ URL และ API Key สำรองได้ กด Ctrl+C เพื่อปิด", flush=True)
            while not active.should_exit:
                time.sleep(5)
                api.check()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception:
        sys.exit("เริ่มหรือรักษาการแชร์ไม่ได้ ตรวจโมเดล API และเครือข่ายของ Pod")
    finally:
        print("หยุดแชร์แล้ว งานที่เริ่มแล้วอาจยังทำต่อ การหยุดแชร์ไม่ได้ปิด Pod หรือหยุดค่าเช่า", flush=True)
