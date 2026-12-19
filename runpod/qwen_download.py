"""Download only the publisher's pinned v23 checkpoint, using the standard library."""
import hashlib
import http.client
import os
import re
import shutil
import time
import urllib.error
import urllib.request
from pathlib import Path

CHECKPOINT = "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors"
REVISION = "691024f438640508f8aa86414863fc15edfb8a84"
URL = f"https://huggingface.co/Phr00t/Qwen-Image-Edit-Rapid-AIO/resolve/{REVISION}/{CHECKPOINT}"
SIZE = 28_431_840_023
SHA256 = "fdb919fc81bea63f13759967fc92c9118142e5c70d4e6795199233a35eefa233"
GIB = 1024 ** 3
CHUNK = 4 * 1024 ** 2


class SecureRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.startswith("https://"):
            raise RuntimeError("แหล่งโมเดลเปลี่ยนไปใช้การเชื่อมต่อที่ไม่ปลอดภัย")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def check_space(folder, remaining, reserve):
    free = shutil.disk_usage(folder).free
    print(f"Volume ว่าง {free/GIB:.1f} GiB ต้องใช้ {(remaining+reserve)/GIB:.1f} GiB")
    if free < remaining + reserve:
        raise RuntimeError("พื้นที่ Network Volume ไม่พอสำหรับไฟล์ที่เหลือและพื้นที่สำรอง")


def length(path):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise RuntimeError(f"ไม่เขียนทับ path ที่ไม่ใช่ไฟล์ปกติ {path.name}")
    return path.stat().st_size if path.exists() else 0


def verified(path, progress):
    if length(path) != SIZE:
        return False
    digest = hashlib.sha256()
    with path.open("rb") as source:
        progress("verify", 0)
        while chunk := source.read(CHUNK):
            digest.update(chunk)
            progress("verify", source.tell())
    return digest.hexdigest() == SHA256


def quarantine(path):
    # Never overwrite an operator's weights, including full-size files of another version.
    backup = path.with_name(f"{path.name}.invalid-{time.time_ns()}")
    path.rename(backup)
    print("แยกไฟล์ที่ตรวจไม่ผ่านไว้ที่", backup.name)


def transfer(part, token, progress):
    offset = length(part)
    headers = {"Accept-Encoding": "identity", "Range": f"bytes={offset}-"}
    request = urllib.request.Request(URL, headers=headers)
    if token:
        # urllib strips unredirected headers on the signed CDN redirect.
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    opener = urllib.request.build_opener(SecureRedirect())
    progress("download", offset)
    with opener.open(request, timeout=60) as response:
        if response.status == 206:
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
            if not match or tuple(map(int, match.groups())) != (offset, SIZE - 1, SIZE):
                raise RuntimeError("ช่วงข้อมูลที่เซิร์ฟเวอร์ส่งกลับไม่ตรงกับไฟล์ v23")
        elif response.status == 200:
            offset = 0  # server ignored Range, never append a second copy
        else:
            raise RuntimeError("แหล่งโมเดลไม่รองรับการดาวน์โหลดนี้")
        if response.headers.get("Content-Length") not in (None, str(SIZE - offset)):
            raise RuntimeError("ขนาดข้อมูลไม่ตรงกับ v23")
        with part.open("ab" if offset else "wb") as out:
            while True:
                chunk = response.read(CHUNK)
                if not chunk:
                    break
                if out.tell() + len(chunk) > SIZE:
                    raise RuntimeError("ไฟล์ที่ได้รับใหญ่กว่าขนาด v23")
                out.write(chunk)
                progress("download", out.tell())
            out.flush()
            os.fsync(out.fileno())
    if length(part) != SIZE:
        raise ConnectionError("incomplete")


def download(target: Path, token, progress):
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_suffix(target.suffix + ".part")
    if verified(target, progress):
        print("SHA-256 ตรง ใช้ checkpoint เดิม")
        return False
    if target.exists():
        if 0 < length(target) < SIZE and not part.exists():
            target.rename(part)
        else:
            quarantine(target)
    if length(part) > SIZE:
        quarantine(part)
    for attempt in range(7):
        if length(part) < SIZE:
            check_space(target.parent, SIZE - length(part), 2 * GIB)
            try:
                transfer(part, token, progress)
            except urllib.error.HTTPError as exc:
                if exc.code in (401, 403):
                    raise RuntimeError("Hugging Face ปฏิเสธสิทธิ์ ตรวจ HF_TOKEN ใน RunPod Secrets") from None
                if exc.code not in (408, 429, 500, 502, 503, 504):
                    raise RuntimeError(f"Hugging Face ตอบ HTTP {exc.code}") from None
            except (OSError, http.client.HTTPException) as exc:
                if isinstance(exc, OSError) and exc.errno in (13, 28, 122):
                    raise RuntimeError("เขียนไฟล์ไม่ได้ ตรวจสิทธิ์และโควตา Volume") from None
            if length(part) < SIZE:
                if attempt < 6:
                    print("การเชื่อมต่อขัดข้อง จะดาวน์โหลดต่อจากไบต์", length(part))
                    time.sleep(min(2 ** attempt, 30))
                continue
        if verified(part, progress):
            os.replace(part, target)
            print("ดาวน์โหลดครบและตรวจ SHA-256 แล้ว")
            return True
        quarantine(part)
        raise RuntimeError("SHA-256 ไม่ตรงกับผู้เผยแพร่ ไม่เปิดบริการ ให้รันคำสั่งเดิมเพื่อลองใหม่")
    raise RuntimeError("ดาวน์โหลดไม่ครบ เก็บ .part ไว้แล้ว รันคำสั่งเดิมเพื่อดาวน์โหลดต่อ")
