"""Local authenticated inference smoke tests. Do not upload test output to Studio."""
import base64
import io
import os
import sys
import time

import httpx
from PIL import Image


def verify(client, video, video_model="wan-2.2-ti2v-5b", movie_image=False):
    prompt = "A yellow paper kite in a blue sky"
    movie_video = video_model == "wan-2.2-i2v-a14b"
    if movie_video:
        # The video-only install must never submit a text-to-image job.
        source = io.BytesIO()
        Image.new("RGB", (512, 512), "skyblue").save(source, "PNG")
        raw = source.getvalue()
    else:
        model = "qwen-image-2512" if movie_image else "qwen-rapid-aio-nsfw-v23"
        reply = client.post("/images/generations", json={"prompt": prompt, "model": model, "size": "512x512"})
        raw = base64.b64decode(reply.raise_for_status().json()["data"][0]["b64_json"], validate=True)
        if movie_image:
            reply = client.post("/images/edits", data={"prompt": "Turn the kite red", "model": "qwen-image-edit-2511",
                                "size": "512x512"}, files={"image": ("source.png", raw, "image/png")})
            raw = base64.b64decode(reply.raise_for_status().json()["data"][0]["b64_json"], validate=True)
    with Image.open(io.BytesIO(raw)) as image:
        image.load()
        if image.size != (512, 512):
            raise RuntimeError("ขนาดภาพทดสอบไม่ตรง")
    if not video:
        return
    fields = {"prompt": prompt, "model": video_model, "size": "640x640", "seconds": "1"}
    files = {k: (None, v) for k, v in fields.items()}
    if movie_video:
        files["input_reference"] = ("source.png", raw, "image/png")
    job = client.post("/videos", files=files).raise_for_status().json()
    path = "/videos/" + job["id"]
    deadline = time.monotonic() + 1800
    while job["status"] != "completed":
        if job["status"] in ("failed", "cancelled") or time.monotonic() > deadline:
            raise RuntimeError("วิดีโอทดสอบไม่สำเร็จ")
        time.sleep(3)
        job = client.get(path).raise_for_status().json()
    clip = client.get(path + "/content").raise_for_status().content
    if clip[4:8] != b"ftyp" and not clip.startswith(b"\x1aE\xdf\xa3"):
        raise RuntimeError("วิดีโอไม่ถูกต้อง")


def verify_duo(client):
    import uuid
    source = io.BytesIO()
    Image.new("RGB", (512, 512), "skyblue").save(source, "PNG")
    reply = client.post("/images/jobs/mali/turn", files={"image": ("sky.png", source.getvalue(), "image/png")},
                        data={"prompt": "วาดว่าวกระดาษสีเหลืองเพิ่มบนพื้นหลังในภาพนี้", "size": "512x512"},
                        headers={"Idempotency-Key": str(uuid.uuid4())}).raise_for_status().json()
    path = "/images/jobs/" + reply["id"]
    deadline = time.monotonic() + 1800
    while reply["status"] != "completed":
        if reply["status"] in ("failed", "cancelled") or time.monotonic() > deadline:
            raise RuntimeError("ทดสอบมะลิ + พู่กันไม่สำเร็จ")
        time.sleep(2)
        reply = client.get(path).raise_for_status().json()
    if reply.get("image_count") != 1 or not reply.get("expanded"):
        raise RuntimeError("มะลิไม่ได้เรียกพู่กันเพื่อสร้างภาพทดสอบ")
    raw = client.get(path + "/content/0").raise_for_status().content
    with Image.open(io.BytesIO(raw)) as image:
        image.load()
        if image.size != (512, 512) or not reply.get("report"):
            raise RuntimeError("ภาพหรือคำตอบของมะลิไม่ครบ")
    free = reply["metrics"].get("vram_free_after_mali_mib")
    if reply["metrics"].get("co_resident"):
        print("ใช้ GPU ร่วมกันระหว่างสร้างภาพ เหลือ VRAM ก่อนสร้าง", reply["metrics"]["vram_free_with_mali_mib"], "MiB")
        return
    if not free:
        raise RuntimeError("ไม่พบผลวัด VRAM")
    print(f"ตรวจการสั่งพู่กัน สลับ GPU และรับภาพกลับมาตอบแล้ว · VRAM ว่างหลังพักมะลิ {free} MiB")


if __name__ == "__main__":
    port = int(os.environ["AICC_PUBLIC_PORT"])
    with httpx.Client(base_url=f"http://127.0.0.1:{port}/v1", trust_env=False, timeout=900,
                      headers={"Authorization": "Bearer " + os.environ["IMAGE_API_KEY"]}) as client:
        if sys.argv[1] == "duo":
            verify_duo(client)
        elif sys.argv[1] == "movie-image":
            verify(client, False, movie_image=True)
        elif sys.argv[1] == "movie-video":
            verify(client, True, "wan-2.2-i2v-a14b")
        else:
            verify(client, sys.argv[1] in ("video", "sulphur"), "sulphur-2-ltx-2.3" if sys.argv[1] == "sulphur" else "wan-2.2-ti2v-5b")
