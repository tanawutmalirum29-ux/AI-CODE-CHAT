"""Exercise the actual loopback model and report elapsed time during cold starts."""
import base64
import json
import struct
import sys
import threading
import time
import urllib.request
import zlib


def red_image():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 64, 64, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress((b"\x00" + b"\xff\x00\x00" * 64) * 64)) + chunk(b"IEND", b""))
    return base64.b64encode(png).decode()


def verify(port, model, *, metadata_only=False):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def call(path, **body):
        request = urllib.request.Request(f"http://127.0.0.1:{port}/api/{path}",
                                         data=json.dumps({"model": model, **body}).encode(),
                                         headers={"Content-Type": "application/json"})
        with opener.open(request, timeout=15 if metadata_only else 600) as response:
            return json.load(response)

    def check(result, content):
        if not result.get("done") or result.get("error") or not content.strip():
            raise RuntimeError("Ollama ทดสอบ inference ไม่ผ่าน ตรวจ server.log")

    if model == "wut-friend":
        if "vision" not in call("show").get("capabilities", []):
            raise RuntimeError("Vision capability missing")
        if metadata_only:
            return
        for message in ({"role": "user", "content": "สวัสดี แนะนำตัวสั้นๆ"},
                        {"role": "user", "content": "What color is this image?", "images": [red_image()]}):
            result = call("chat", messages=[message], stream=False, options={"num_predict": 128})
            content = result.get("message", {}).get("content", "")
            check(result, content)
            print(content, flush=True)
    else:
        result = call("generate", prompt="Reply with OK. /no_think", stream=False, options={"num_predict": 64})
        check(result, result.get("response", ""))


def main(port, model):
    started = time.monotonic()
    finished = threading.Event()

    def progress():
        while not finished.wait(10):
            print(f"กำลังทดสอบการตอบของ Ollama • {int(time.monotonic() - started)} วินาที", flush=True)

    print(f"กำลังโหลดและทดสอบ {model} ครั้งแรก อาจใช้เวลาหลายนาที", flush=True)
    threading.Thread(target=progress, daemon=True).start()
    try:
        verify(port, model)
    finally:
        finished.set()
    print(f"ทดสอบ inference ผ่านใน {time.monotonic() - started:.1f} วินาที", flush=True)


if __name__ == "__main__":
    if sys.argv[3:] == ["--metadata"]:
        verify(int(sys.argv[1]), sys.argv[2], metadata_only=True)
    else:
        main(int(sys.argv[1]), sys.argv[2])
