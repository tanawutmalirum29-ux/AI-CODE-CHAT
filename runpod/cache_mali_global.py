"""Stream only Mali's four weights to an attached Global Volume. No installer or GPU."""
from __future__ import annotations

import http.client
import os
from pathlib import Path
import sys
import tempfile
import time
import urllib.error
import urllib.request

# The pipe-to-python command must also work alongside older Phukan installs.
# Load only the pinned storage helpers, without updating the active checkout.
REVISION = "8d928c19a1712f65783585b8c64d08d87341a1a3"
BASE = f"https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/{REVISION}/runpod/"
HELPERS = ("global_volume.py", "pod_ports.py", "port_cleanup.py", "model_sources.py",
           "qwen_download.py", "model_receipts.py", "storage.py", "manifests/assets.json")


class RemoteWeights:
    """Read-only source for Store.publish. Resume transient disconnects on the same open output."""

    def __init__(self, asset, http_module):
        self.asset = asset
        self.opener = urllib.request.build_opener(http_module.SecureRedirect())
        self.position = self.retries = 0
        self.response = None

    def connect(self):
        if not self.asset.url.startswith("https://huggingface.co/AtomicChat/"):
            raise ValueError("แหล่งดาวน์โหลดมะลิไม่ตรงกับรายการ")
        req = urllib.request.Request(self.asset.url, headers={"Accept-Encoding": "identity"})
        if self.position:
            req.add_header("Range", f"bytes={self.position}-")
        token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN")
        if token:
            req.add_unredirected_header("Authorization", "Bearer " + token)
        self.response = self.opener.open(req, timeout=90)
        expected = f"bytes {self.position}-{self.asset.size-1}/{self.asset.size}"
        if (self.response.status == 206 and self.response.headers.get("Content-Range") != expected
                or self.response.status == 200 and self.position
                or self.response.status not in (200, 206)
                or self.response.headers.get("Content-Length") not in (None, str(self.asset.size - self.position))):
            self.close()
            raise RuntimeError("ช่วงหรือขนาดข้อมูลจากแหล่งดาวน์โหลดไม่ตรงกับไฟล์มะลิ")

    def close(self):
        if self.response is not None:
            self.response.close()
            self.response = None

    def open(self, mode):
        if mode != "rb":
            raise ValueError("read only")
        self.connect()
        return self

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def read(self, amount):
        while self.position < self.asset.size:
            try:
                if self.response is None:
                    self.connect()
                chunk = self.response.read(min(amount, self.asset.size - self.position))
                if not chunk:
                    raise ConnectionError("short read")
                self.position += len(chunk)
                return chunk
            except (OSError, http.client.HTTPException) as exc:
                self.close()
                if self.retries >= 5 or getattr(exc, "code", None) in (401, 403, 404):
                    raise
                self.retries += 1
                print(f"กำลังเชื่อมต่อใหม่ที่ {self.position:,} ไบต์")
                time.sleep(2 ** self.retries)
        return b""


def cache(root):
    import global_volume
    import storage

    env = dict(os.environ, AICC_STORAGE="global")
    volume = global_volume.select(root, global_volume.attachment(env), global_volume.mounts(), env)
    if volume.mode != "global":
        raise RuntimeError("ต้องใช้ Global Volume เท่านั้น")
    volume.probe()
    assets = storage.catalog()["qwen4"]
    report = storage.Report(root)
    report.path = root / "progress.json"
    store = storage.Store(root, volume, report, {"qwen4": assets})
    for i, asset in enumerate(assets, 1):
        print(f"มะลิ {i}/{len(assets)} • {Path(asset.path).name} • {asset.size:,} ไบต์")
        store.begin(asset, "qwen4")
        if store.existing(asset, reuse=True):
            print("มีไฟล์ที่ตรวจ SHA-256 ผ่านแล้ว ข้ามการดาวน์โหลด")
            continue
        store.publish(asset, RemoteWeights(asset, storage.http))
    volume.check()
    print(f"มะลิครบ {len(assets)} ไฟล์ ตรวจ SHA-256 ผ่านแล้วบน Global Volume • {volume.directory}")


def main():
    if not os.getenv("RUNPOD_POD_ID"):
        sys.exit("กรุณาเปิด Terminal ของ RunPod ที่แนบ Global Volume ไว้")
    if not (os.getenv("RUNPOD_API_KEY") or os.getenv("AICC_RUNPOD_READ_KEY")):
        sys.exit("ยืนยัน Global Volume ไม่ได้ ตรวจสิทธิ์อ่าน Pod ของ RUNPOD_API_KEY หรือ AICC_RUNPOD_READ_KEY")
    # Only helper code, progress and receipts use tmpfs. Model data goes
    # straight to a descriptor pinned to the Global mount by Volume.create.
    mountinfo = Path("/proc/self/mountinfo").read_text().splitlines()
    if not any(row.split()[4] == "/dev/shm" and row.split(" - ")[1].startswith("tmpfs ") for row in mountinfo):
        sys.exit("ไม่พบ tmpfs ที่ /dev/shm จึงหยุดก่อนดาวน์โหลด")
    sys.dont_write_bytecode = True
    with tempfile.TemporaryDirectory(dir="/dev/shm", prefix="mali-") as tmp:
        root = Path(tmp)
        (root / "manifests").mkdir()
        for filename in HELPERS:
            with urllib.request.urlopen(BASE + filename, timeout=30) as reply:
                if reply.geturl() != BASE + filename:
                    sys.exit("ที่อยู่โค้ดตรวจสอบ Global Volume เปลี่ยนไป จึงหยุดทำงาน")
                (root / filename).write_bytes(reply.read(1024 * 1024))
        sys.path.insert(0, tmp)
        cache(root)


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as exc:
        sys.exit(f"ดาวน์โหลดไม่สำเร็จ HTTP {exc.code} ตรวจสิทธิ์และการเชื่อมต่อ")
    except (OSError, http.client.HTTPException) as exc:
        sys.exit(f"ดาวน์โหลดหรือเขียน Global ไม่สำเร็จ ({type(exc).__name__}) ตรวจ Volume และการเชื่อมต่อ")
    except (ValueError, RuntimeError) as exc:
        sys.exit("ยืนยัน Global Volume ไม่ได้ ตรวจสิทธิ์อ่าน Pod และการเชื่อมต่อ" if "--local" in str(exc) else str(exc))
