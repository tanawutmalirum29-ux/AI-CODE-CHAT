"""One model catalog for verified Runpod volumes and standalone Pod disks."""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

import qwen_download as http
import global_volume
from global_volume import LABELS, binding, mounts
from model_sources import Sources, folders

HERE = Path(__file__).resolve().parent
# Also read the original v1 random object names, including damaged uploads.
NAME = re.compile(r"([a-f0-9]{64})-([0-9]+)(?:-[a-f0-9]{32})?\.model")


def catalog():
    groups = json.loads((HERE / "manifests/assets.json").read_text())
    data = {k: [http.Asset(**row) for row in rows] for k, rows in groups.items()}
    data["image"] = [http.image_asset()]
    # Standalone FaceFusion uses .assets as its local replica root. Its shared
    # detector and safety weights use the very same objects as the managed API.
    for a in data["hyperswap"]:
        name = Path(a.path).name
        key = "ff-hyperswap_1a_256" if name.startswith("hyperswap_1a_256.") else "ff-common"
        data.setdefault(key, []).append(http.Asset("models/" + name, a.size, a.sha256, a.url))
    paths = {}
    for assets in data.values():
        for a in assets:
            path = Path(a.path)
            if (path.is_absolute() or ".." in path.parts or not path.name or a.size <= 0
                    or not re.fullmatch("[0-9a-f]{64}", a.sha256)
                    or paths.setdefault(path, a.sha256) != a.sha256
                    or not a.url.startswith("https://")):
                raise ValueError("รายการโมเดลไม่ปลอดภัย")
    return data


def selection(profile):
    if profile in ("14", "32", "vl", "mali4", "mali17", "mali06", "mali4u"):
        raise ValueError("ชุดนี้เลิกใช้แล้ว เลือก qwen4 หรือ duo")
    if profile == "combo":
        profile = "duo"
    if profile.startswith("ff-") and profile != "ff-common" and not profile.startswith("ff-crossface_"):
        shared = ["ff-common"]
        for family in ("ghost", "hififace", "simswap"):
            if profile.startswith("ff-" + family + "_"):
                shared.append("ff-crossface_" + family)
        return [*shared, profile]
    return {"duo": ["qwen4", "image", "moderation"],
            "image": ["image", "moderation"],
            "video": ["image", "moderation", "wan"],
            "sulphur": ["image", "moderation", "sulphur"]}.get(profile, [profile])


def checked(root, relative):
    dest = root / relative
    if not dest.is_relative_to(root) or dest.resolve() != dest:
        raise ValueError("เส้นทางไม่ปลอดภัย")
    return dest


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as f:
        json.dump(data, f)
    os.replace(f.name, path)


@contextmanager
def model_lock(digest):
    # All installers in the Pod share this lock, even with distinct AICC_LOCAL_ROOTs.
    root = Path("/tmp") / f"aicc-locks-{os.geteuid()}"
    root.mkdir(mode=0o700, exist_ok=True)
    if root.resolve() != root or root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o077:
        raise RuntimeError("โฟลเดอร์ล็อกไม่ปลอดภัย")
    fd = os.open(root / digest, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


class Report:
    def __init__(self, local, **state):
        self.local = local
        self.path = Path(os.environ["AICC_STATUS"]) if "AICC_STATUS" in os.environ else local / "runpod/install.json"
        self.state = state
        self.start = float(os.environ.get("AICC_STARTED", time.time()))
        self.last = 0

    def update(self, **fields):
        self.state.update(fields, seconds=max(0, int(time.time() - self.start)),
                          localFree=shutil.disk_usage(self.local).free)
        atomic(self.path, self.state)

    def progress(self, phase, position):
        now = time.monotonic()
        if position == 0 or phase != self.state.get("phase") or position < self.offset:
            self.since, self.offset, self.last = now, position, 0
        if now - self.last < 1 and position != self.size:
            return
        self.last = now
        speed = int((position - self.offset) / max(now - self.since, .001))
        percent = int(100 * position / self.size)
        self.update(phase=phase, percent=percent, bytesPerSecond=speed)
        print(f"{self.state['model']} {phase} {percent}% {speed/1e6:.1f} MB/s", flush=True)


def object_receipt(volume_id, mount_id, path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("ไฟล์บน Volume ไม่ปลอดภัย")
    return [volume_id, os.environ.get("RUNPOD_POD_ID"), mount_id, path.name,
            info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


class Store:
    def __init__(self, local, volume, report, groups=None):
        self.local, self.volume, self.report = local, volume, report
        self.directory = volume.directory
        self.label = LABELS[volume.mode]
        self.standalone = volume.mode == "ephemeral"
        self.groups = groups or catalog()
        self.assets = {a.sha256: a for rows in self.groups.values() for a in rows}
        roots = list(folders(local, volume.networks))
        # Previous coders could point at a directory outside the managed store on this same volume.
        roots.append(volume.path / "aicc-coder-models")
        self.sources = Sources(roots, self.assets.values(), self.directory)
        self.checked_at = 0
        self.used = 0
        self.index = {}
        self.listed = set()
        self.valid = set()
        self.bad = set()
        self.writer = self.standalone or os.getenv("AICC_WRITER_POD", "") in ("", os.getenv("RUNPOD_POD_ID"))
        self.limit = None
        if not self.standalone and "AICC_MAX_BYTES" in os.environ:
            self.limit = int(os.environ["AICC_MAX_BYTES"])
        elif volume.mode == "global" and "AICC_OTHER_BYTES" in os.environ:
            other = int(os.environ["AICC_OTHER_BYTES"])
            if other < 0:
                raise ValueError("AICC_OTHER_BYTES ต้องไม่ติดลบ")
            self.limit = max(0, 90_000_000_000 - other)
        volume.check()
        self.report.update(**binding(volume), writable=self.writer, verified=[], reused=[])
        if self.standalone:
            self.status()
            return
        # One listing per installation. Count actual object sizes, never the size in a filename.
        for file in self.directory.iterdir():
            if not file.name.startswith(".probe-"):
                self.record(file)
        self.status()
        if volume.mode == "global":
            print("Global คิดค่าคำขอและพื้นที่เกิน 100 GB รวมทั้งบัญชี ตรวจยอดใน Console")

    def record(self, file):
        if file in self.listed:
            return
        info = file.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("พบไฟล์พิเศษหรือ symlink ในคลังโมเดล")
        self.used += info.st_size
        self.listed.add(file)
        match = NAME.fullmatch(file.name)
        if match and match[1] in self.assets:
            if info.st_size == int(match[2]) == self.assets[match[1]].size:
                self.index.setdefault(match[1], []).append(file)
            else:
                self.bad.add(file)
                print("ขนาดไม่ครบ เก็บต้นฉบับไว้", file.name)

    def status(self):
        inventory = {}
        if self.standalone:
            # Count actual files at the registered runtime paths, without a second copy or a remote index.
            self.index.clear()
            files = set()
            self.used = 0
            for rows in self.groups.values():
                for asset in rows:
                    dest = self.local / asset.path
                    if dest.is_symlink() or dest.resolve() != dest or not dest.is_file():
                        continue
                    info = dest.stat()
                    key = (info.st_dev, info.st_ino)
                    if key not in files:
                        files.add(key)
                        self.used += info.st_size
                    if info.st_size == asset.size:
                        self.index.setdefault(asset.sha256, set()).add(dest)
        for name, group in self.groups.items():
            present = [a for a in group if self.index.get(a.sha256) and
                       (not self.standalone or self.local / a.path in self.index[a.sha256])]
            if present:
                size = sum({a.sha256: a.size for a in present}.values())
                inventory[name] = dict(bytes=size, complete=len(present) == len(group))
        budget = None if self.limit is None else max(0, self.limit - self.used)
        self.report.update(cacheBytes=self.used, inventory=inventory, budget=budget, damaged=len(self.bad))
        print(f"{self.label} • {self.used} bytes ใน {self.directory or self.local}")
        for name, item in inventory.items():
            state = "ตรวจ SHA-256 แล้ว" if item["complete"] and all(a.sha256 in self.valid for a in self.groups[name]) else (
                "พบครบตามขนาด ยังไม่ตรวจ SHA-256" if item["complete"] else "ไม่ครบ")
            print(name, item["bytes"], "bytes", state)

    def progress(self, phase, position):
        # Stop an ongoing transfer on detach. Reading mountinfo incurs no object requests.
        now = time.monotonic()
        if not position or now - self.checked_at >= 2:
            self.volume.check_live()
            self.checked_at = now
        self.report.progress(phase, position)

    def begin(self, asset, group):
        self.report.size = asset.size
        self.report.offset = 0
        self.report.since = time.monotonic()
        self.report.update(model=group, phase="verify", percent=0, bytesPerSecond=0)

    def canonical(self, asset):
        return self.directory / f"{asset.sha256}-{asset.size}.model"

    def refresh(self, asset):
        # Directory listings may lag a write. Probe the deterministic name after taking the lock.
        path = self.canonical(asset)
        if path not in self.listed:
            try:
                self.record(path)
            except FileNotFoundError:
                pass

    def restore(self, source, asset, target):
        progress = self.progress
        if target is None:
            return http.verified(source, progress, asset)
        if source.resolve() != source or http.length(source) != asset.size:
            return False
        digest = hashlib.sha256()
        progress("restore", 0)
        with source.open("rb") as src, tempfile.NamedTemporaryFile(
                dir=target.parent, delete=False) as dst:
            stage = Path(dst.name)
            try:
                while chunk := src.read(http.CHUNK):
                    if dst.tell() + len(chunk) > asset.size:
                        return False
                    dst.write(chunk)
                    digest.update(chunk)
                    progress("restore", dst.tell())
                dst.close()
                if digest.hexdigest() != asset.sha256 or stage.stat().st_size != asset.size:
                    return False
                if target.exists():
                    http.quarantine(target)
                stage.replace(target)
                return True
            finally:
                stage.unlink(missing_ok=True)

    def receipt(self, path):
        return object_receipt(self.volume.volume_id, self.volume.mount.number, path)

    def receipt_path(self, asset):
        return checked(self.local, f"runpod/verified/{asset.sha256}.json")

    def existing(self, asset, target=None, *, verified_local=False):
        self.volume.check()
        self.refresh(asset)
        files = self.index.get(asset.sha256, [])
        for source in files.copy():
            # Only use a previous readback on the same Pod, after hashing the local replica.
            # A new Pod, metadata change, audit or migration always reads the actual object.
            receipt = self.receipt_path(asset)
            if verified_local and receipt.is_file():
                try:
                    if json.loads(receipt.read_text()) == self.receipt(source):
                        print(f"สำเนา Pod ผ่าน SHA-256 และ metadata ตรงกับผลตรวจ {self.label} ครั้งก่อน")
                        self.valid.add(asset.sha256)
                        return True
                except (ValueError, FileNotFoundError):
                    pass
            if self.restore(source, asset, target):
                atomic(receipt, self.receipt(source))
                self.valid.add(asset.sha256)
                return True
            print(self.label, "SHA-256 ไม่ผ่าน เก็บต้นฉบับไว้", source.name)
            files.remove(source)
            self.bad.add(source)
        return False

    def require_write(self, asset):
        self.volume.check()
        if not self.writer:
            raise RuntimeError("โมเดลไม่ครบ ให้ติดตั้งบน AICC_WRITER_POD ก่อน ไม่ดาวน์โหลดลง Pod นี้")
        if self.limit is not None and self.used + asset.size > self.limit:
            raise RuntimeError("เกินงบพื้นที่ Volume ตรวจ AICC_MAX_BYTES / AICC_OTHER_BYTES")

    def publish(self, asset, source):
        self.require_write(asset)
        path = self.canonical(asset)
        if path in self.listed:
            # Preserve a corrupt or truncated original. Never truncate a shared object.
            path = path.with_name(f"{path.stem}-{secrets.token_hex(16)}.model")
        progress = self.progress
        progress("publish", 0)
        with source.open("rb") as src, self.volume.create(path.name) as out:
            count = 0
            while chunk := src.read(http.CHUNK):
                if count + len(chunk) > asset.size or out.write(chunk) != len(chunk):
                    raise OSError(f"เขียน {self.label} ไม่ครบ")
                count += len(chunk)
                progress("publish", count)
        self.volume.check()
        # Close then re-open on the mount. A successful local download is never sufficient.
        for delay in (1, 2, 4, 8, 16, 32):
            if http.length(path) == asset.size:
                break
            self.volume.check_live()
            time.sleep(delay)
        if count != asset.size or not http.verified(path, progress, asset):
            raise OSError(f"{self.label} อ่านกลับแล้ว SHA-256 หรือขนาดไม่ตรง เก็บต้นฉบับไว้")
        self.record(path)
        atomic(self.receipt_path(asset), self.receipt(path))
        self.valid.add(asset.sha256)
        print(self.label, "เขียนและตรวจ SHA-256 แล้ว", path.name)

    def ensure(self, asset, token):
        target = checked(self.local, asset.path)
        target.parent.mkdir(parents=True, exist_ok=True)
        progress = self.progress
        with model_lock(asset.sha256):
            self.volume.check()
            local = http.verified(target, progress, asset)
            if self.standalone:
                if local:
                    self.valid.add(asset.sha256)
                    return "ephemeral"
            else:
                if self.existing(asset, None if local else target, verified_local=local):
                    return self.volume.mode + ("+local" if local else "")
                self.require_write(asset)
            if local:
                source = "local"
            elif (old := self.sources.find(asset)) and self.restore(old, asset, target):
                source = "import"
            else:
                self.volume.check()
                try:
                    http.download(target, token, progress, asset)
                except RuntimeError as exc:
                    if "SHA-256" not in str(exc):
                        raise
                    self.volume.check()
                    http.download(target, token, progress, asset)
                source = "origin"
            if self.standalone:
                # Downloads and source imports already checked SHA-256 during transfer.
                if source == "manifest" and not http.verified(target, progress, asset):
                    raise OSError("ตรวจ manifest บน Pod ไม่ผ่าน")
                self.valid.add(asset.sha256)
            else:
                self.publish(asset, target)
            return source

    def global_mali(self, asset):
        """Verify in place or stream directly to the pinned Global mount."""
        from cache_mali_global import RemoteWeights
        with model_lock(asset.sha256):
            if self.existing(asset):
                return "global"
            self.require_write(asset)
            old = self.sources.find(asset)
            self.publish(asset, old or RemoteWeights(asset, http))
            return "import" if old else "origin"

    def audit(self, migrate=False):
        if self.standalone:
            raise ValueError("ต้องระบุ Volume เพื่อตรวจหรือย้าย")
        copied = 0
        for digest, asset in self.assets.items():
            group = next(k for k, rows in self.groups.items() if asset in rows)
            self.begin(asset, group)
            with model_lock(digest):
                if self.existing(asset):
                    print(f"ใช้ {self.label} เดิม", asset.path, asset.size)
                    continue
                if migrate and (path := self.sources.find(asset)):
                    self.publish(asset, path)
                    copied += 1
        self.volume.check()
        self.status()
        verified = [k for k, rows in self.groups.items() if all(a.sha256 in self.valid for a in rows)]
        self.report.update(verified=verified, phase="unverified")
        print("ชุดที่ตรวจครบ", verified)
        if migrate:
            print(f"คัดลอกและอ่านกลับผ่าน {copied} ไฟล์ ไม่ลบต้นฉบับ")
            if self.sources.errors:
                raise RuntimeError("อ่านแหล่งเดิมไม่ครบ ตรวจสิทธิ์ก่อนรัน migrate อีกครั้ง")
        if self.bad:
            raise RuntimeError("พบไฟล์เสียหรือไม่ครบ ตรวจรายการด้านบน ไม่มีการลบไฟล์")


def check_capacity(local, models, groups, reserve, mode=None, *, reclaim=0):
    direct = mode == "global" and "qwen4" in models and "image" in models
    unique = {a.sha256: a for group in models for a in groups[group]}
    total = sum(a.size for a in unique.values())
    if direct:
        for asset in groups["qwen4"]:
            unique.pop(asset.sha256, None)
        print("มะลิอ่านจาก Global โดยตรง ไม่คัดลอกโมเดลลงดิสก์ Pod")
    need = 0
    for asset in unique.values():
        path = checked(local, asset.path)
        if http.length(path) != asset.size:
            partial = http.length(path.with_name(path.name + ".part"))
            ranges = path.with_name(path.name + ".part.ranges")
            if ranges.exists():
                state = json.loads(ranges.read_text())
                partial = asset.size - sum(b-p for p,b in zip(state["offsets"], state["bounds"][1:]))
            need += asset.size - (partial if partial <= asset.size else 0)
    print(f"เลือก {models} รวม {total} bytes ก่อนหักไฟล์เดิม")
    print(f"ไฟล์ที่ต้องเพิ่มบน Pod {need/1024**3:.1f} GiB • สำรอง {reserve/1024**3:.1f} GiB")
    # Only the first preflight credits removable bytes. prepare() checks actual free space again.
    http.check_space(local, max(0, need + reserve - reclaim), 0)
    return direct


def mali_paths(local):
    """Keep GGUF shard names adjacent for llama.cpp without links inside the store."""
    assets = catalog()["qwen4"]
    status = Path(os.environ.get("AICC_STATUS", local / "runpod/install.json"))
    state = json.loads(status.read_text()) if status.exists() else {}
    if not state.get("globalMali"):
        return [checked(local, a.path) for a in assets]
    if state.get("mode") != "global" or "qwen4" not in state.get("verified", []):
        raise RuntimeError("ยังไม่ได้ตรวจมะลิบน Global")
    global_volume.check_runtime(local, state)
    directory = Path(state["mountPath"]) / global_volume.DIRECTORY
    links = checked(local, "runpod/qwen4-prompt/global-links")
    links.mkdir(parents=True, exist_ok=True)
    result = []
    for asset in assets:
        receipt = json.loads(checked(local, f"runpod/verified/{asset.sha256}.json").read_text())
        name = receipt[3]
        match = NAME.fullmatch(name)
        if not match or match[1] != asset.sha256 or int(match[2]) != asset.size:
            raise RuntimeError("ชื่อไฟล์มะลิบน Global ไม่ตรงกับรายการ")
        target = checked(directory, name)
        if receipt != object_receipt(state["volumeId"], state["mountId"], target):
            raise RuntimeError("ไฟล์มะลิบน Global เปลี่ยนหลังตรวจ SHA-256")
        link = links / Path(asset.path).name
        if link.is_symlink() and link.readlink() != target:
            link.unlink()
        if not link.is_symlink():
            link.symlink_to(target)
        result.append(link)
    return result


def prepare(store, profile, reserve, token=""):
    groups, report = store.groups, store.report
    models = selection(profile)
    direct = check_capacity(store.local, models, groups, reserve, store.volume.mode)
    report.state["globalMali"] = bool(direct)
    seen = {}
    completed, reused = [], []
    for group in models:
        hits = True
        for asset in groups[group]:
            store.begin(asset, group)
            start = time.monotonic()
            if direct and group == "qwen4":
                source = store.global_mali(asset)
            elif asset.sha256 in seen:
                source_path, source = seen[asset.sha256]
                dest = checked(store.local, asset.path)
                dest.parent.mkdir(parents=True, exist_ok=True)
                if dest.exists() and not dest.samefile(source_path):
                    http.quarantine(dest)
                if not dest.exists():
                    os.link(source_path, dest)
            else:
                source = store.ensure(asset, token if asset.url.startswith("https://huggingface.co/") else "")
                seen[asset.sha256] = (store.local / asset.path, source)
            hits &= source.split("+")[0] == store.volume.mode
            print(f"{group} {asset.path} {asset.size} bytes {source} {time.monotonic()-start:.3f}s")
        store.volume.check()
        if hits:
            reused.append(group)
            print(f"ใช้โมเดลเดิมจาก {store.label}", group)
        completed.append(group)
        report.update(verified=completed.copy(), reused=reused.copy())
    store.status()
    report.update(phase="setup", model="", bytesPerSecond=0, percent=0)
