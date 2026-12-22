"""Exercise the actual loopback model and report elapsed time during cold starts."""
import base64
import json
import struct
import sys
import threading
import time
import urllib.request
import zlib


def color_sample(rgb):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 64, 64, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress((b"\x00" + rgb * 64) * 64)) + chunk(b"IEND", b""))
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
        # Keep the question identical across images so a fixed answer cannot pass.
        question = "ภาพนี้มีสีอะไร ตอบเฉพาะชื่อสีเป็นภาษาไทยหนึ่งคำ"
        for prompt, rgb, expected in (
            ("ตอบเฉพาะคำว่า พร้อม ห้ามเติมคำอื่นหรือเครื่องหมาย", None, ("พร้อม",)),
            (question, b"\xff\x00\x00", ("แดง", "สีแดง")),
            (question, b"\x00\xff\x00", ("เขียว", "สีเขียว")),
        ):
            message = {"role": "user", "content": prompt}
            if rgb:
                message["images"] = [color_sample(rgb)]
            result = call("chat", messages=[message], stream=False, think=False, keep_alive="2m",
                          options={"num_predict": 32, "temperature": 0})
            content = result.get("message", {}).get("content", "").strip()
            check(result, content)
            if content not in expected:
                raise RuntimeError(f"ทดสอบคำสั่งภาษาไทยและภาพไม่ผ่าน คาดว่า {expected[0]} ได้ {content!r}")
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
