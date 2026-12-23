"""Resumable local transfers for pinned assets. Defaults to the original v23 checkpoint."""
from concurrent.futures import ThreadPoolExecutor
import json
import tempfile
import threading
from dataclasses import dataclass
import hashlib
import http.client
import os
import re
import shutil
import stat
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
PARALLEL_MIN = 256 * 1024**2


@dataclass(frozen=True)
class Asset:
    path: str
    size: int
    sha256: str
    url: str


def image_asset():
    return Asset("ComfyUI/models/checkpoints/" + CHECKPOINT, SIZE, SHA256, URL)


class SecureRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.startswith("https://"):
            raise RuntimeError("แหล่งโมเดลเปลี่ยนไปใช้การเชื่อมต่อที่ไม่ปลอดภัย")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def check_space(folder, remaining, reserve):
    free = shutil.disk_usage(folder).free
    print(f"ดิสก์ Pod ว่าง {free/GIB:.1f} GiB ต้องใช้ {(remaining+reserve)/GIB:.1f} GiB")
    if free < remaining + reserve:
        raise RuntimeError("พื้นที่ดิสก์ใน Pod ไม่พอสำหรับไฟล์ที่เหลือและพื้นที่สำรอง")


def length(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return 0
    if not stat.S_ISREG(info.st_mode):
        raise RuntimeError(f"ไม่เขียนทับ path ที่ไม่ใช่ไฟล์ปกติ {path.name}")
    return info.st_size


def verified(path, progress, asset=None):
    asset = asset or image_asset()
    if length(path) != asset.size:
        return False
    digest = hashlib.sha256()
    with path.open("rb") as source:
        progress("verify", 0)
        while chunk := source.read(CHUNK):
            digest.update(chunk)
            progress("verify", source.tell())
    return digest.hexdigest() == asset.sha256


def quarantine(path):
    # Never overwrite an operator's weights, including full-size files of another version.
    backup = path.with_name(f"{path.name}.invalid-{time.time_ns()}")
    path.rename(backup)
    print("แยกไฟล์ที่ตรวจไม่ผ่านไว้ที่", backup.name)


def transfer(part, token, progress, asset):
    offset = length(part)
    headers = {"Accept-Encoding": "identity", "Range": f"bytes={offset}-"}
    request = urllib.request.Request(asset.url, headers=headers)
    if token:
        # urllib strips unredirected headers on the signed CDN redirect.
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    opener = urllib.request.build_opener(SecureRedirect())
    progress("download", offset)
    with opener.open(request, timeout=60) as response:
        if response.status == 206:
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
            if not match or tuple(map(int, match.groups())) != (offset, asset.size - 1, asset.size):
                raise RuntimeError("ช่วงข้อมูลที่เซิร์ฟเวอร์ส่งกลับไม่ตรงกับไฟล์โมเดล")
        elif response.status == 200:
            offset = 0  # server ignored Range, never append a second copy
        else:
            raise RuntimeError("แหล่งโมเดลไม่รองรับการดาวน์โหลดนี้")
        if response.headers.get("Content-Length") not in (None, str(asset.size - offset)):
            raise RuntimeError("ขนาดข้อมูลไม่ตรงกับโมเดล")
        with part.open("ab" if offset else "wb") as out:
            while True:
                chunk = response.read(CHUNK)
                if not chunk:
                    break
                if out.tell() + len(chunk) > asset.size:
                    raise RuntimeError("ไฟล์ที่ได้รับใหญ่กว่าขนาดโมเดล")
                out.write(chunk)
                progress("download", out.tell())
            out.flush()
            os.fsync(out.fileno())
    if length(part) != asset.size:
        raise ConnectionError("incomplete")


def parallel(part, token, progress, asset, workers):
    """Local sparse file + durable range offsets. Return False on a non-range origin."""
    journal = part.with_name(part.name + ".ranges")
    if journal.is_symlink():
        raise RuntimeError("ไม่ใช้ symlink เป็นไฟล์สถานะ")
    initial = length(part)
    if journal.exists() and part.exists():
        state = json.loads(journal.read_text())
        if state["digest"] != asset.sha256:
            quarantine(part)
            quarantine(journal)
            return False
        offsets = state["offsets"]
        boundaries = state["bounds"]
        if not (2 <= len(offsets) <= 8 and len(boundaries) == len(offsets)+1
                and 0 <= boundaries[0] <= initial and boundaries[-1] == asset.size
                and all(boundaries[i] <= n <= boundaries[i+1] for i,n in enumerate(offsets))):
            raise RuntimeError("ข้อมูลดาวน์โหลดต่อไม่ถูกต้อง")
    else:
        if initial >= asset.size or workers < 2 or asset.size-initial < PARALLEL_MIN:
            return False
        boundaries = [initial + (asset.size-initial)*i//workers for i in range(workers+1)]
        offsets = boundaries[:-1]
        state = {"digest": asset.sha256, "offsets": offsets, "bounds": boundaries}

    def downloaded():
        return asset.size - sum(end-pos for pos,end in zip(offsets, boundaries[1:]))

    lock = threading.Lock()
    stop = threading.Event()
    check_space(part.parent, asset.size-downloaded(), 2*GIB)
    with part.open("r+b" if part.exists() else "w+b") as stream:
        def save():
            os.fsync(stream.fileno())
            with tempfile.NamedTemporaryFile(mode="w", dir=part.parent, delete=False) as tmp:
                json.dump(state, tmp)
            os.replace(tmp.name, journal)

        def fetch(i):
            end = boundaries[i+1]
            for attempt in range(7):
                if offsets[i] >= end or stop.is_set():
                    return
                pos = offsets[i]
                req = urllib.request.Request(asset.url, headers={"Accept-Encoding":"identity",
                                             "Range":f"bytes={pos}-{end-1}"})
                if token:
                    req.add_unredirected_header("Authorization", f"Bearer {token}")
                try:
                    with urllib.request.build_opener(SecureRedirect()).open(req, timeout=60) as response:
                        expected = f"bytes {pos}-{end-1}/{asset.size}"
                        if response.status != 206 or response.headers.get("Content-Range") != expected:
                            stop.set()
                            return
                        while pos < end and not stop.is_set():
                            data = response.read(min(CHUNK, end-pos))
                            if not data:
                                raise ConnectionError("incomplete")
                            if os.pwrite(stream.fileno(), data, pos) != len(data):
                                raise RuntimeError("เขียนข้อมูลลง Pod ไม่ครบ")
                            pos += len(data)
                            with lock:
                                offsets[i] = pos
                                progress("download", downloaded())
                                if pos == end or (pos-boundaries[i]) % (64*1024**2) == 0:
                                    save()
                    return
                except (OSError, http.client.HTTPException) as exc:
                    if isinstance(exc, urllib.error.HTTPError) and exc.code in (400, 416):
                        stop.set()
                        return
                    if getattr(exc, "errno", None) in (13, 28, 122) or attempt == 6:
                        stop.set()
                        raise RuntimeError("โหลดแบบขนานไม่ครบ เก็บจุดดาวน์โหลดต่อไว้แล้ว") from None
                    stop.wait(min(2**attempt, 30))

        progress("download", downloaded())
        save()
        with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
            list(pool.map(fetch, range(len(offsets))))
        if stop.is_set():
            stream.truncate(offsets[0])
        elif downloaded() != asset.size:
            raise RuntimeError("ดาวน์โหลดไฟล์ไม่ครบ")
    journal.unlink()
    return not stop.is_set()


def download(target: Path, token, progress, asset=None):
    asset = asset or image_asset()
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_suffix(target.suffix + ".part")
    if verified(target, progress, asset):
        print("SHA-256 ตรง ใช้ checkpoint เดิม")
        return False
    if target.exists():
        if 0 < length(target) < asset.size and not part.exists():
            target.rename(part)
        else:
            quarantine(target)
    if length(part) > asset.size:
        quarantine(part)
    workers = int(os.environ.get("AICC_DOWNLOAD_WORKERS", "4"))
    if not 1 <= workers <= 8:
        raise ValueError("AICC_DOWNLOAD_WORKERS ต้องเป็น 1–8")
    parallel(part, token, progress, asset, workers)
    for attempt in range(7):
        if length(part) < asset.size:
            check_space(target.parent, asset.size - length(part), 2 * GIB)
            try:
                transfer(part, token, progress, asset)
            except urllib.error.HTTPError as exc:
                if exc.code in (401, 403):
                    raise RuntimeError("Hugging Face ปฏิเสธสิทธิ์ ตรวจ HF_TOKEN ใน RunPod Secrets") from None
                if exc.code not in (408, 429, 500, 502, 503, 504):
                    raise RuntimeError(f"แหล่งโมเดลตอบ HTTP {exc.code}") from None
            except (OSError, http.client.HTTPException) as exc:
                if isinstance(exc, OSError) and exc.errno in (13, 28, 122):
                    raise RuntimeError("เขียนไฟล์ไม่ได้ ตรวจสิทธิ์และโควตา Volume") from None
            if length(part) < asset.size:
                if attempt < 6:
                    print("การเชื่อมต่อขัดข้อง จะดาวน์โหลดต่อจากไบต์", length(part))
                    time.sleep(min(2 ** attempt, 30))
                continue
        if verified(part, progress, asset):
            os.replace(part, target)
            print("ดาวน์โหลดครบและตรวจ SHA-256 แล้ว")
            return True
        quarantine(part)
        raise RuntimeError("SHA-256 ไม่ตรงกับผู้เผยแพร่ ไม่เปิดบริการ ให้รันคำสั่งเดิมเพื่อลองใหม่")
    raise RuntimeError("ดาวน์โหลดไม่ครบ เก็บ .part ไว้แล้ว รันคำสั่งเดิมเพื่อดาวน์โหลดต่อ")
