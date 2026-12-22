"""Runpod model store. POSIX operations are confined to the local runtime tree."""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import time
from pathlib import Path

import qwen_download as http

HERE = Path(__file__).resolve().parent
LIMIT = 90_000_000_000
NAME = re.compile(r"([a-f0-9]{64})-([0-9]+)-[a-f0-9]{32}\.model")
NETWORK = {"nfs", "nfs4", "ceph", "fuse.ceph", "fuse.juicefs", "lustre", "beegfs"}


def mounts():
    def unescape(s):
        return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), s)
    table = {}
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        split = line.index("-")
        table[Path(unescape(line[4]))] = (line[split + 1], unescape(line[split + 2]))
    return table


def detect(local, table, mode="auto", path="", network_id=""):
    if mode not in ("auto", "network", "global", "ephemeral"):
        raise ValueError("AICC_STORAGE ต้องเป็น auto, global, network หรือ ephemeral")
    if mode == "ephemeral":
        return mode, None
    selected = Path(path) if path else None
    if selected and (not selected.is_absolute() or selected == Path("/") or selected not in table):
        raise ValueError("AICC_VOLUME ต้องชี้ไปที่ mount จริง")
    options = []
    for mount, (fs, source) in table.items():
        if selected and selected != mount:
            continue
        if mount == Path("/") or mount.is_relative_to(local) or local.is_relative_to(mount):
            continue
        signature = (fs + " " + source).lower()
        if selected and mode != "auto":
            kind = mode
        elif mount == Path("/workspace-global") or re.search(r'global[-_]?volume|gcsfuse|s3fs|mountpoint-s3|goofys|rclone', signature):
            kind = "global"
        elif fs in NETWORK or (network_id and network_id in source):
            kind = "network"
        elif network_id and (mount == Path("/workspace-2") or
                             (mount == Path("/workspace") and Path("/workspace-2") not in table
                              and (Path("/workspace-global") in table or not fs.startswith("fuse")))):
            kind = "network"
        elif fs.startswith("fuse") and mount == Path("/workspace"):
            print("พบ FUSE ที่ /workspace ใช้ข้อจำกัดของ Global ตรวจชนิดจริงใน Console")
            kind = "global"
        else:
            continue
        if mode in ("auto", kind):
            options.append((kind, mount))
    if not options:
        if selected or mode != "auto":
            raise ValueError("ระบุทั้ง AICC_STORAGE และ AICC_VOLUME ตาม mount ใน Console")
        print("ไม่พบชนิด Volume ที่ยืนยันได้ ใช้ Pod ชั่วคราว (กำหนด AICC_STORAGE และ AICC_VOLUME ได้)")
        return "ephemeral", None
    return min(options, key=lambda item: (item[0] != "global", str(item[1]) != "/workspace", str(item[1])))


def import_mount(local, table, mode, volume, path="", network_id=""):
    """Optional read-only source while moving a legacy Pod to a Global Volume."""
    if mode != "global" or path == "off":
        return None
    if path:
        _, source = detect(local, table, "network", path)
        if (source.is_relative_to(volume) or volume.is_relative_to(source)):
            raise ValueError("AICC_IMPORT_NETWORK ต้องเป็นอีก mount หนึ่ง")
        return source
    for mount in (Path("/workspace"), Path("/workspace-2")):
        if mount not in table or mount.is_relative_to(volume) or volume.is_relative_to(mount):
            continue
        try:
            if detect(local, table, "auto", str(mount), network_id)[0] == "network":
                return mount
        except ValueError:
            continue
    return None


def catalog():
    groups = json.loads((HERE / "manifests/assets.json").read_text())
    data = {k: [http.Asset(**row) for row in rows] for k, rows in groups.items()}
    data["image"] = [http.image_asset()]
    return data


def selection(profile):
    return {"combo": ["vl", "image"], "video": ["image", "wan"], "sulphur": ["image", "sulphur"]}.get(profile, [profile])


def checked(root, relative):
    dest = root / relative
    if not dest.is_relative_to(root) or dest.resolve() != dest:
        raise ValueError("เส้นทางไม่ปลอดภัย")
    return dest


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name("." + path.name + ".new")
    with temp.open("w") as f:
        json.dump(data, f)
    temp.replace(path)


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


class Store:
    """Index immutable objects once. Never trust a remote filename or manifest for integrity."""
    def __init__(self, local, mode, volume, report, writer=False, other=None, legacy=None):
        self.local, self.mode, self.volume, self.report = local, mode, volume, report
        self.directory = volume / "aicc-models-v1" if volume else None
        self.index = {}
        self.legacy = legacy if mode == "global" else None
        self.legacy_index = {}
        if self.legacy:
            print(f"ค้นหาโมเดลเดิมแบบอ่านอย่างเดียวที่ {self.legacy}")
            try:
                for file in checked(self.legacy, "aicc-models-v1").iterdir():
                    if match := NAME.fullmatch(file.name):
                        self.legacy_index.setdefault(match[1], []).append(file)
            except FileNotFoundError:
                pass
            except (OSError, ValueError):
                print("ข้ามดัชนี Network ที่อ่านไม่ได้")
        self.used = 0
        self.writer = bool(writer and volume)
        self.remaining = None
        self.manifest = []
        self.ledger = local / "runpod/cache-reservations.json"
        self.reserved = {}
        if mode == "global":
            print("Global คิดค่าคำขอตั้งแต่ครั้งแรก ตรวจยอดรวมบัญชีเองใน Console")
            if other is None:
                self.writer = False
            elif other < 0:
                raise ValueError("AICC_OTHER_BYTES ต้องไม่ติดลบ")
        try:
            if volume:
                checked(volume, "aicc-models-v1")
                try:
                    entries = list(self.directory.iterdir())
                except FileNotFoundError:
                    entries = []
                if self.writer and mode == "global" and self.ledger.exists():
                    self.reserved = json.loads(self.ledger.read_text())
                for file in entries:
                    match = NAME.fullmatch(file.name)
                    if self.writer:
                        if file.is_symlink() or not file.is_file():
                            raise OSError("unsafe entry")
                        actual = file.stat().st_size
                        self.used += actual
                        self.reserved.pop(file.name, None)
                        if match and actual != int(match[2]):
                            continue
                    elif match:
                        self.used += int(match[2])
                    if match:
                        self.index.setdefault(match[1], []).append(file)
                # Charge attempts that have not become visible in this Pod yet.
                self.used += sum(self.reserved.values())
                # The writer may see its own upload by name before the next
                # directory listing. Avoid re-publishing a verified local hit.
                for name in self.reserved:
                    if match := NAME.fullmatch(name):
                        self.index.setdefault(match[1], []).append(self.directory / name)
                if mode == "network":
                    self.remaining = shutil.disk_usage(volume).free
                elif other is not None:
                    self.remaining = max(0, LIMIT - other - self.used)
        except OSError:
            print("อ่านรายการแคชไม่ครบ ปิดการเขียน ใช้ต้นทางเมื่อจำเป็น")
            self.writer = False
            self.used = None
        self.status()

    def reserve(self, name, size):
        if self.mode == "global":
            self.reserved[name] = size
            atomic(self.ledger, self.reserved)
        self.used += size
        self.remaining -= size

    def status(self):
        if self.mode == "global" and self.remaining is not None and self.remaining < LIMIT // 10:
            print("เตือน ใกล้เต็มหรือเกินเพดาน Global ที่ตั้งไว้")
        self.report.update(mode=self.mode, cacheBytes=self.used, budget=self.remaining, writable=self.writer)
        print(f"{self.mode} cache={self.used} bytes budget={self.remaining} write={self.writer}")

    def sources(self, asset):
        if not self.volume:
            return
        for source in self.index.get(asset.sha256, []):
            yield self.mode, source
        if self.mode == "network":
            yield self.mode, self.volume / asset.path
        if self.legacy:
            for source in self.legacy_index.get(asset.sha256, []):
                yield "network", source
            yield "network", self.legacy / asset.path

    def restore(self, source, asset, target):
        stage = target.with_name(target.name + ".restore")
        try:
            if source.resolve() != source or http.length(source) != asset.size:
                return False
            digest = hashlib.sha256()
            self.report.progress("restore", 0)
            with source.open("rb") as src, stage.open("wb") as dst:
                while chunk := src.read(http.CHUNK):
                    if dst.tell() + len(chunk) > asset.size:
                        return False
                    dst.write(chunk)
                    digest.update(chunk)
                    self.report.progress("restore", dst.tell())
            if digest.hexdigest() != asset.sha256 or stage.stat().st_size != asset.size:
                print("SHA-256 แคชไม่ผ่าน เก็บไฟล์ต้นฉบับไว้")
                return False
            if target.exists():
                http.quarantine(target)
            stage.replace(target)
            return True
        except OSError:
            print("อ่านแคชไม่ได้ ลองแหล่งถัดไป")
            return False
        finally:
            stage.unlink(missing_ok=True)

    def publish(self, asset, target):
        if not self.writer or self.remaining is None or self.remaining < asset.size + 65536:
            if self.writer:
                print("งบพื้นที่ไม่พอ เก็บเฉพาะใน Pod")
            return
        name = f"{asset.sha256}-{asset.size}-{secrets.token_hex(16)}.model"
        self.reserve(name, asset.size)
        try:
            self.directory.mkdir(exist_ok=True)
            self.report.progress("publish", 0)
            # Unique name per attempt, sequential write. No POSIX primitives on the mount.
            with target.open("rb") as src, (self.directory / name).open("wb") as out:
                count = 0
                while chunk := src.read(http.CHUNK):
                    if count + len(chunk) > asset.size:
                        raise OSError("local file changed")
                    count += out.write(chunk)
                    self.report.progress("publish", count)
                if count != asset.size:
                    raise OSError("short write")
            self.manifest.append(dict(name=name, size=asset.size, sha256=asset.sha256))
        except OSError:
            print("เขียนแคชไม่สำเร็จ ใช้สำเนาใน Pod และระงับการเขียน")
            self.writer = False
        self.status()

    def finish(self):
        if self.manifest and self.writer:
            data = json.dumps(self.manifest).encode()
            if len(data) <= self.remaining:
                try:
                    name = secrets.token_hex(16) + ".json"
                    self.reserve(name, len(data))
                    (self.directory / name).write_bytes(data)
                except OSError:
                    print("เขียน manifest ไม่สำเร็จ")
                self.status()

    def ensure(self, asset, token):
        target = checked(self.local, asset.path)
        target.parent.mkdir(parents=True, exist_ok=True)
        self.report.size = asset.size
        self.report.offset = 0
        self.report.since = time.monotonic()
        progress = self.report.progress
        if http.verified(target, progress, asset):
            if self.writer and not self.index.get(asset.sha256) and (
                    self.mode != "network" or not (self.volume / asset.path).is_file()):
                self.publish(asset, target)
            return "local"
        part = target.with_name(target.name + ".part")
        if not part.exists() or shutil.disk_usage(target.parent).free >= asset.size + 2 * http.GIB:
            for kind, source in self.sources(asset):
                http.check_space(target.parent, asset.size, 2 * http.GIB)
                if self.restore(source, asset, target):
                    if self.mode == "global" and kind == "network":
                        self.publish(asset, target)
                    return kind
        if target.exists():
            http.quarantine(target)
        try:
            http.download(target, token, progress, asset)
        except RuntimeError as exc:
            if "SHA-256" not in str(exc) or part.exists():
                raise
            http.download(target, token, progress, asset)
        self.publish(asset, target)
        return "origin"


def check_capacity(local, models, groups, reserve, *, reclaim=0):
    unique = {a.sha256: a for group in models for a in groups[group]}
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
    print(f"เลือก {models} รวม {sum(a.size for a in unique.values())} bytes ก่อนหักไฟล์เดิม")
    # Only the first preflight credits removable bytes. prepare() checks actual free space again.
    http.check_space(local, max(0, need + reserve - reclaim), 0)


def prepare(store, profile, reserve, token=""):
    groups = catalog()
    completed = []
    seen = {}
    report = store.report
    models = selection(profile)
    if store.volume:
        report.update(cached=[k for k, group in groups.items()
                              if all(a.sha256 in store.index for a in group)])
    check_capacity(store.local, models, groups, reserve)
    for group in models:
        report.update(model=group, phase="verify", percent=0, bytesPerSecond=0)
        for asset in groups[group]:
            start = time.monotonic()
            if asset.sha256 in seen:
                # Aliases share one inode on the local POSIX disk only.
                dest = checked(store.local, asset.path)
                source_path = store.local / seen[asset.sha256]
                if dest != source_path:
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    if dest.exists() and not dest.samefile(source_path):
                        http.quarantine(dest)
                    if not dest.exists():
                        os.link(source_path, dest)
                continue
            source = store.ensure(asset, token if asset.url.startswith("https://huggingface.co/") else "")
            seen[asset.sha256] = asset.path
            print(f"{group} {asset.size} bytes {source} {time.monotonic()-start:.3f}s")
        if group in ("14", "32", "vl"):
            native = json.loads((HERE / f"manifests/{group}.json").read_text())
            atomic(checked(store.local, native["path"]), native["manifest"])
        completed.append(group)
        report.update(verified=completed.copy())
    store.finish()
    report.update(phase="setup", model="", bytesPerSecond=0, percent=0)
