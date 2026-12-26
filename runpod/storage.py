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
import model_receipts
import global_volume as gv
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
    if profile in ("movie-image", "movie-video"):
        # install_packages.py verifies this shared Bridge wheel for both phases.
        return [profile, "moderation"]
    return {"duo": ["qwen4", "image", "moderation"],
            "image": ["image", "moderation"],
            "video": ["image", "moderation", "wan"],
            "sulphur": ["image", "moderation", "sulphur"]}.get(profile, [profile])


DIRECT_GROUPS = {"qwen4", "image", "moderation", "qwen3-coder-30b", "qwen25-coder-14b"}


def direct_enabled(volume):
    setting = os.getenv("AICC_DIRECT_MODELS", "auto")
    if setting not in ("auto", "0", "1"):
        raise ValueError("AICC_DIRECT_MODELS must be auto, 0 or 1")
    return volume.mode == "global" and setting != "0"


def alias_path(root, asset):
    relative = Path(asset.path)
    parent = checked(root, Path("runpod/model-links") / relative.parent)
    return parent / relative.name


def model_path(root, asset):
    """Return the verified replica, or a selected read-only model alias."""
    status = os.getenv("AICC_STATUS") or root / "runpod/install.json"
    if not Path(status).is_file():
        return checked(root, asset.path)
    state = json.loads(Path(status).read_text())
    record = state.get("directModels", {}).get(asset.path)
    if record is None:
        return checked(root, asset.path)
    gv.check_runtime(root, state)
    if state["mode"] != "global":
        raise RuntimeError("direct model requires the verified Global mount")
    name = record.get("object", "")
    match = NAME.fullmatch(name)
    if not match or match[1] != asset.sha256 or int(match[2]) != asset.size:
        raise ValueError("invalid direct model object")
    mount = Path(state["mountPath"])
    volume = gv.Volume(mount, gv.mounts()[mount], state["volumeId"])
    source = volume.directory / name
    if model_receipts.metadata(volume, source, asset) != record:
        raise RuntimeError("direct model changed; rerun installer to verify SHA-256")
    alias = alias_path(root, asset)
    if not alias.is_symlink() or alias.resolve() != source:
        raise RuntimeError("direct model alias changed; rerun installer")
    return alias


def comfy_paths(root, state):
    """Prepend only the managed v23 subtree. Leave older ComfyUI files intact."""
    asset = http.image_asset()
    if asset.path not in state.get("directModels", {}):
        return ""
    alias = model_path(root, asset)
    config = checked(root, "runpod/direct-checkpoints.yaml")
    directory = alias.parents[len(Path(http.CHECKPOINT).parts)-1]
    # JSON is a YAML subset. The default path must take precedence over any
    # previous local checkpoint of the same name, without changing that file.
    atomic(config, {"aicc": {"is_default": True, "checkpoints": str(directory)}})
    return str(config)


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
        disk = shutil.disk_usage(self.local)
        delta = int(os.environ.get("AICC_DISK_START", disk.free)) - disk.free
        self.state.update(fields, seconds=max(0, int(time.time() - self.start)),
                          localFree=disk.free, diskDelta=delta, diskUsed=getattr(disk, "used", None),
                          observedPeakDelta=max(self.state.get("observedPeakDelta", 0), delta))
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
        self.direct = direct_enabled(volume)
        self.direct_models = {}
        self.hits, self.hashed = set(), set()
        self.transferred = {"download": 0, "verify": 0, "restore": 0, "publish": 0}
        self.stats = {"files": []}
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
        if phase in ("verify", "restore"):
            self.hashed.add(self.active)
        if phase in self.transferred and phase == self.previous_phase:
            self.transferred[phase] += max(0, position - self.previous_position)
        self.previous_phase, self.previous_position = phase, position
        self.report.progress(phase, position)

    def begin(self, asset, group):
        self.active = asset.sha256
        self.previous_phase, self.previous_position = "", 0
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

    def local_receipt_path(self, asset):
        key = hashlib.sha256(asset.path.encode()).hexdigest()
        return checked(self.local, f"runpod/verified/local-{key}.json")

    def verified_local(self, target, asset):
        info = model_receipts.local_metadata(target, asset)
        receipt = self.local_receipt_path(asset)
        if info and os.getenv("AICC_VERIFY_FULL") != "1":
            try:
                if json.loads(receipt.read_text()) == info:
                    self.hits.add(asset.sha256)
                    print("[model] local metadata HIT", asset.path)
                    return True
            except (OSError, ValueError):
                pass
        if not http.verified(target, self.progress, asset):
            return False
        if info != model_receipts.local_metadata(target, asset):
            raise RuntimeError("model changed during verification")
        if info:
            atomic(receipt, info)
        return True

    def link(self, asset, source, before):
        if model_receipts.metadata(self.volume, source, asset) != before:
            raise RuntimeError("model changed before direct handoff")
        alias = alias_path(self.local, asset)
        alias.parent.mkdir(parents=True, exist_ok=True)
        if alias.exists() and not alias.is_symlink():
            raise ValueError("model alias would overwrite a local file")
        temp = alias.with_name(".link-" + secrets.token_hex(16))
        try:
            temp.symlink_to(source)
            temp.replace(alias)
        finally:
            temp.unlink(missing_ok=True)
        self.direct_models[asset.path] = before
        self.valid.add(asset.sha256)
        return "global+direct"

    def receipt_hit(self, asset, source, record):
        if model_receipts.valid(self.volume, record, promote=self.writer):
            return True
        # 90ea5b2 also saved a Pod-local proof during verified replica
        # restore. Require the complete mount and inode tuple, never size alone.
        pod = os.getenv("RUNPOD_POD_ID")
        if not pod or os.getenv("AICC_VERIFY_FULL") == "1" or not model_receipts.reusable(record):
            return False
        path = checked(self.local, f"runpod/verified/{asset.sha256}.json")
        try:
            if not path.is_file() or path.stat().st_size > 8192:
                return False
            info = source.lstat()
            prior = [self.volume.volume_id, pod, self.volume.mount.number, source.name,
                     info.st_dev, info.st_ino, asset.size, record["mtime"], record["ctime"]]
            if json.loads(path.read_text()) != prior or model_receipts.metadata(self.volume, source, asset) != record:
                return False
        except (ValueError, OSError, RecursionError):
            return False
        if self.writer:
            model_receipts.save(self.volume, record)
        print("[model] matched legacy Pod SHA-256 receipt", source.name)
        return True

    def direct_hit(self, asset):
        self.volume.check()
        self.refresh(asset)
        # Check committed generations first. A preserved corrupt original
        # must not trigger another 28 GB read after a repair.
        for source in reversed(self.index.get(asset.sha256, [])):
            before = model_receipts.metadata(self.volume, source, asset)
            if self.receipt_hit(asset, source, before):
                self.hits.add(asset.sha256)
                print("[model] Global verification receipt HIT", source.name)
                return self.link(asset, source, before)

    def verify_object(self, source, asset, target=None):
        before = model_receipts.metadata(self.volume, source, asset)
        # On coarse object clocks let the write tick end before taking the
        # initial proof. Reused receipts never incur this wait.
        if self.writer and not model_receipts.reusable(before):
            delay = (max(before["mtime"], before["ctime"]) + 10**9 - time.time_ns()) / 10**9
            if 0 < delay <= 1:
                time.sleep(delay)
                before = model_receipts.metadata(self.volume, source, asset)
        reusable = model_receipts.reusable(before)
        reason = ("--verify-full" if os.getenv("AICC_VERIFY_FULL") == "1" else
                  "ตรวจพร้อมคัดลอก" if target else
                  "เวลาไฟล์ไม่เสถียร" if not reusable else
                  "ไม่พบผล SHA-256 ที่ตรงกับ Volume, object, mtime และ ctime หรือยืนยันเวลา v1 ไม่ได้")
        print("[model] SHA-256", source.name, reason, flush=True)
        if not self.restore(source, asset, target):
            self.bad.add(source)
            return None
        if model_receipts.metadata(self.volume, source, asset) != before:
            raise RuntimeError("model changed during verification")
        if self.writer and reusable:
            model_receipts.save(self.volume, before)
        return before

    def ensure_direct(self, asset, token):
        hit = self.direct_hit(asset)
        if hit:
            return hit
        with model_lock(asset.sha256), model_receipts.writer_lock(self.volume, asset, self.writer):
            hit = self.direct_hit(asset)
            if hit:
                return hit
            for source in reversed(self.index.get(asset.sha256, [])):
                before = self.verify_object(source, asset)
                if before:
                    return self.link(asset, source, before)
                print("[model] SHA-256 failed, preserving original", source.name)
            self.require_write(asset)
            # Import in place, or stage exactly ONE resumable transfer. Never
            # repurpose a user file as a part, nor move an old Pod replica.
            local = checked(self.local, asset.path)
            source = local if self.verified_local(local, asset) else self.sources.find(asset)
            stage = staging(self.local, asset)
            if not source:
                stage.parent.mkdir(parents=True, exist_ok=True)
                self.download(stage, token, asset)
                source = stage
            try:
                path, record = self.publish(asset, source)
            except FileExistsError:
                # Some object mounts implement exclusive create but no flock.
                # Never adopt the competing generation before verifying it.
                self.refresh(asset)
                path = self.canonical(asset)
                record = self.verify_object(path, asset)
                if not record:
                    raise RuntimeError("incomplete concurrent publication, retry install")
            result = self.link(asset, path, record)
            if source == stage:
                stage.unlink()
            return result + ("+origin" if source == stage else "+import")

    def existing(self, asset, target=None, *, verified_local=False, reuse=False):
        self.volume.check()
        self.refresh(asset)
        files = self.index.get(asset.sha256, [])
        for source in reversed(files.copy()):
            if (verified_local or reuse and target is None) and self.receipt_hit(asset, source, model_receipts.metadata(self.volume, source, asset)):
                self.hits.add(asset.sha256)
                self.valid.add(asset.sha256)
                return True
            # Replica creation hashes while copying. Audits always read the object.
            if self.verify_object(source, asset, target):
                self.valid.add(asset.sha256)
                return True
            print(self.label, "SHA-256 ไม่ผ่าน เก็บต้นฉบับไว้", source.name)
            files.remove(source)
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
        record = self.verify_object(path, asset) if count == asset.size else None
        if not record:
            raise OSError(f"{self.label} อ่านกลับแล้ว SHA-256 หรือขนาดไม่ตรง เก็บต้นฉบับไว้")
        self.record(path)
        self.valid.add(asset.sha256)
        print(self.label, "เขียนและตรวจ SHA-256 แล้ว", path.name)
        return path, record

    def download(self, target, token, asset):
        try:
            http.download(target, token, self.progress, asset)
        except RuntimeError as exc:
            if "SHA-256" not in str(exc):
                raise
            self.volume.check()
            http.download(target, token, self.progress, asset)

    def ensure(self, asset, token):
        target = checked(self.local, asset.path)
        target.parent.mkdir(parents=True, exist_ok=True)
        progress = self.progress
        with model_lock(asset.sha256):
            self.volume.check()
            local = self.verified_local(target, asset)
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
                self.download(target, token, asset)
                source = "origin"
            if self.standalone:
                # Downloads and source imports already checked SHA-256 during transfer.
                if source == "manifest" and not http.verified(target, progress, asset):
                    raise OSError("ตรวจ manifest บน Pod ไม่ผ่าน")
                self.valid.add(asset.sha256)
            else:
                self.publish(asset, target)
            return source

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


def staging(local, asset):
    return checked(local, f"runpod/model-staging/{asset.sha256}.download")


def check_capacity(local, models, groups, reserve, *, reclaim=0, direct_digests=(), direct=False):
    unique = {a.sha256: a for group in models for a in groups[group]}
    eligible = {a.sha256 for name in models if direct and name in DIRECT_GROUPS for a in groups[name]}
    need = peak = 0
    for asset in unique.values():
        if asset.sha256 in direct_digests:
            continue
        path = checked(local, asset.path)
        if asset.sha256 in eligible:
            if http.length(path) == asset.size:
                continue  # candidate for import; checked against SHA-256 before use
            path = staging(local, asset)
        if http.length(path) != asset.size:
            partial = http.length(path.with_name(path.name + ".part"))
            ranges = path.with_name(path.name + ".part.ranges")
            if ranges.exists():
                state = json.loads(ranges.read_text())
                partial = asset.size - sum(b-p for p,b in zip(state["offsets"], state["bounds"][1:]))
            remaining = asset.size - (partial if 0 <= partial <= asset.size else 0)
            if asset.sha256 in eligible:
                peak = max(peak, remaining)
            else:
                need += remaining
    print(f"เลือก {models} รวม {sum(a.size for a in unique.values())} bytes ก่อนหักไฟล์เดิม")
    # Only the first preflight credits removable bytes. prepare() checks actual free space again.
    # Preserve the previous runtime envelope. For Duo, report the planning
    # allowances separately from the measured free-space deltas.
    gib = 1024**3
    safety = min(2 * gib, reserve)
    cache = min(2 * gib, reserve - safety)
    temp = min(2 * gib, reserve - safety - cache)
    plan = dict(replicas=need, staging=peak, runtime=reserve-safety-cache-temp,
                cache=cache, temporary=temp, headroom=safety)
    print("[disk] GiB", " ".join(f"{key}={value/gib:.2f}" for key, value in plan.items()))
    # Completed staging files are released before setup builds or extracts
    # runtimes. Reserve free space for the larger phase, not both at once.
    plan["required"] = max(0, need + max(reserve, peak + safety) - reclaim)
    http.check_space(local, plan["required"], 0)
    return plan


def prepare(store, profile, reserve, token=""):
    groups, report = store.groups, store.report
    models = selection(profile)
    direct_digests = {a.sha256 for group in models if group in DIRECT_GROUPS for a in groups[group]
                      if store.direct and store.index.get(a.sha256)}
    started = time.monotonic()
    store.stats["mode"] = "direct" if store.direct and DIRECT_GROUPS.intersection(models) else "replica"
    print("[model]", store.stats["mode"], store.label)
    store.stats["diskPlan"] = check_capacity(store.local, models, groups, reserve,
                                             direct_digests=direct_digests, direct=store.direct)
    seen = {}
    completed, reused = [], []
    for group in models:
        hits = True
        for asset in groups[group]:
            store.begin(asset, group)
            start = time.monotonic()
            if asset.sha256 in seen:
                source_path, source = seen[asset.sha256]
                dest = checked(store.local, asset.path)
                dest.parent.mkdir(parents=True, exist_ok=True)
                if dest.exists() and not dest.samefile(source_path):
                    http.quarantine(dest)
                if not dest.exists():
                    os.link(source_path, dest)
            else:
                ensure = store.ensure_direct if store.direct and group in DIRECT_GROUPS else store.ensure
                source = ensure(asset, token if asset.url.startswith("https://huggingface.co/") else "")
                if not source.startswith("global+direct"):
                    seen[asset.sha256] = (store.local / asset.path, source)
                    info = model_receipts.local_metadata(store.local / asset.path, asset)
                    if info:
                        atomic(store.local_receipt_path(asset), info)
            hits &= source.split("+")[0] == store.volume.mode and not source.endswith(("+origin", "+import"))
            store.stats["files"].append(dict(path=asset.path, source=source, bytes=asset.size,
                                              seconds=round(time.monotonic()-start, 4)))
            print(f"{group} {asset.path} {asset.size} bytes {source} {time.monotonic()-start:.3f}s")
        store.volume.check()
        if hits:
            reused.append(group)
            print(f"ใช้โมเดลเดิมจาก {store.label}", group)
        completed.append(group)
        report.update(verified=completed.copy(), reused=reused.copy(), directModels=dict(store.direct_models))
    store.status()
    stats = store.stats
    if store.direct and reserve:
        # A resumed partial or a concurrently changed object can invalidate
        # estimates. Recheck real free space before any runtime extraction.
        http.check_space(store.local, 0, reserve)
    stats.update(receiptHits=len(store.hits), skipped=len(store.hits - store.hashed), rechecked=len(store.hashed),
                 downloadedBytes=store.transferred["download"], verifiedBytes=store.transferred["verify"] + store.transferred["restore"],
                 copiedBytes=store.transferred["restore"], publishedBytes=store.transferred["publish"],
                 seconds=round(time.monotonic()-started, 4))
    print("[model] " + " ".join(f"{k}={v}" for k, v in stats.items() if k not in ("files", "diskPlan")))
    report.update(phase="setup", model="", bytesPerSecond=0, percent=0, modelStats=stats)
