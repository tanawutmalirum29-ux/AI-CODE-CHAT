"""Bind Runpod's control-plane attachment to a live Linux mount before any model IO."""
from __future__ import annotations

import http.client
import json
import os
import re
import secrets
from dataclasses import dataclass
from pathlib import Path

import pod_ports

VOLUME_ID = "cmxxeunli000007kx7du8h9ye"
VOLUME_NAME = "limited_lime_tiglon"
DIRECTORY = "aicc-models-v1"
HELP = (f"ตรวจ Storage → Global volume {VOLUME_NAME} ({VOLUME_ID}) ใน Runpod Console "
        "และแนบตอน Deploy Pod ตรวจสิทธิ์อ่าน/เขียนและยอดเงิน ห้ามสร้าง mount ด้วย mkdir")


@dataclass(frozen=True)
class Mount:
    number: int
    fs: str
    source: str
    readonly: bool


def mounts():
    def decode(value):
        return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), value)
    table = {}
    for row in Path("/proc/self/mountinfo").read_text().splitlines():
        left, right = row.split(" - ", 1)
        fields = left.split()
        fs, source, options = right.split()[:3]
        path = Path(decode(fields[4]))
        table[path] = Mount(int(fields[0]), fs, decode(source),
                            "ro" in (fields[5] + "," + options).split(","))
    return table


def attachment(env):
    pod = env.get("RUNPOD_POD_ID", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{4,55}", pod):
        raise ValueError("ต้องรันใน Pod ที่มี RUNPOD_POD_ID")
    key = env.get("AICC_RUNPOD_READ_KEY") or env.get("RUNPOD_API_KEY")
    hint = "ใช้ Runpod Secret ชื่อ AICC_RUNPOD_READ_KEY ที่อ่าน GET /v2/pods/{id} ของ Pod นี้ได้"
    if not key:
        raise ValueError("ไม่มี RUNPOD_API_KEY " + hint)
    try:
        data = json.loads(pod_ports.request("api.runpod.io", "/v2/pods/" + pod, key))
    except (OSError, http.client.HTTPException, ValueError, RuntimeError) as exc:
        # The response includes secrets. Never log the body, headers or an arbitrary exception.
        code = str(exc) if re.fullmatch(r"HTTP \d{3}", str(exc)) else type(exc).__name__
        raise RuntimeError(f"ยืนยัน Global Volume ผ่าน Runpod ไม่ได้ ({code}) {hint}") from None
    if not isinstance(data, dict) or data.get("id") != pod or not isinstance(data.get("mounts"), dict):
        raise ValueError("Runpod API ไม่ยืนยัน Pod และ mounts ของเครื่องนี้")
    return data["mounts"]


def select(local, spec, table, env):
    if env.get("AICC_STORAGE", "global") not in ("auto", "global"):
        raise ValueError("ต้องใช้ Global Volume เท่านั้น เอา AICC_STORAGE เดิมออก")
    items = spec.get("global")
    if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
        raise ValueError("ไม่พบ Global Volume หนึ่งชุดที่แนบกับ Pod นี้")
    item = items[0]
    if item.get("volumeId") != VOLUME_ID:
        raise ValueError("Global Volume ID ไม่ตรงกับ " + VOLUME_ID)
    raw = item.get("path")
    if not raw:
        # path is optional in API v2. Never infer it from a conventional folder name.
        matches = [p for p, m in table.items() if re.search(
            rf"(?<![A-Za-z0-9]){VOLUME_ID}(?![A-Za-z0-9])", m.source)]
        if len(matches) != 1:
            raise ValueError("API ไม่คืน path และระบุ mount จาก Volume ID ไม่ได้ ตรวจ mount path ตอน Deploy")
        raw = str(matches[0])
    if not isinstance(raw, str) or not raw.startswith("/") or any(ord(c) < 32 for c in raw):
        raise ValueError("mount path ไม่ถูกต้อง")
    path = Path(raw)
    if env.get("AICC_VOLUME") and Path(env["AICC_VOLUME"]) != path:
        raise ValueError("AICC_VOLUME ไม่ตรงกับ mount ของ Runpod เอาตัวแปรนี้ออก")
    if (path not in table or path == Path("/") or path.resolve() != path or
            path.is_relative_to(local) or local.is_relative_to(path)):
        raise ValueError("ไม่พบ mount จริงแยกจากดิสก์ Pod ตรงกับ Runpod API")
    mount = table[path]
    if mount.readonly or mount.fs in {"overlay", "tmpfs", "ramfs", "proc", "sysfs", "devtmpfs", "nfs", "nfs4",
                                     "ext4", "xfs", "btrfs", "fuse.juicefs", "ceph"}:
        raise ValueError("mount อ่านอย่างเดียวหรือเป็นดิสก์ชนิดอื่น")
    networks = [Path(n["path"]) for n in spec.get("network") or []
                if isinstance(n, dict) and isinstance(n.get("path"), str)]
    if path in networks or any(p.is_relative_to(path / DIRECTORY) for p in table):
        raise ValueError("พบ mount ซ้อนหรือชนกับ Network Volume")
    legacy = env.get("AICC_IMPORT_NETWORK")
    if legacy and legacy != "off" and Path(legacy) not in networks:
        raise ValueError("AICC_IMPORT_NETWORK ต้องตรงกับ Network Volume ที่แนบ")
    sources = tuple(p for p in networks if p in table and p != Path("/") and
                    not (p.is_relative_to(path) or path.is_relative_to(p)) and
                    (not legacy or str(p) == legacy))
    return Volume(path, mount, sources)


@dataclass(frozen=True)
class Volume:
    path: Path
    mount: Mount
    networks: tuple = ()

    @property
    def directory(self):
        return self.path / DIRECTORY

    def check_live(self):
        table = mounts()
        if table.get(self.path) != self.mount or any(p.is_relative_to(self.directory) for p in table):
            raise RuntimeError("Global Volume หลุดหรือ mount เปลี่ยนระหว่างทำงาน")

    def check(self, *, initializing=False):
        self.check_live()
        if not initializing and not self.directory.is_dir():
            raise RuntimeError("อ่านโฟลเดอร์ Global ไม่ได้ หยุดการดาวน์โหลด")
        if self.path.resolve() != self.path or self.directory.resolve() != self.directory:
            raise RuntimeError("Global Volume มี symlink ในตำแหน่งจัดเก็บ")

    def open_directory(self, path):
        # Pin the actual mount, even if a lazy unmount races a subsequent write.
        fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
        try:
            info = Path(f"/proc/self/fdinfo/{fd}").read_text()
            if not re.search(rf"^mnt_id:\s+{self.mount.number}$", info, re.M):
                raise RuntimeError("mount ID เปลี่ยน หยุดเขียน")
            return fd
        except BaseException:
            os.close(fd)
            raise

    def create(self, name):
        self.check()
        fd = self.open_directory(self.directory)
        try:
            return os.fdopen(os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW,
                                     0o600, dir_fd=fd), "wb")
        finally:
            os.close(fd)

    def probe(self):
        self.check(initializing=True)
        fd = self.open_directory(self.path)
        try:
            try:
                os.mkdir(DIRECTORY, dir_fd=fd)
            except FileExistsError:
                pass
        finally:
            os.close(fd)
        name = ".probe-" + secrets.token_hex(16)
        payload = secrets.token_bytes(32)
        with self.create(name) as stream:
            stream.write(payload)
        fd = self.open_directory(self.directory)
        try:
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd), "rb") as stream:
                if stream.read(33) != payload:
                    raise OSError("ข้อมูลทดสอบอ่านกลับไม่ตรง")
        finally:
            try:
                os.unlink(name, dir_fd=fd)
            finally:
                os.close(fd)
        self.check()
        print(f"Global Volume {VOLUME_ID} • {self.path} • mount {self.mount.number} อ่าน/เขียนและอ่านกลับผ่าน")


def connect(local):
    volume = select(local, attachment(os.environ), mounts(), os.environ)
    volume.probe()
    return volume
