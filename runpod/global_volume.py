"""Bind Runpod's control-plane attachment to a live Linux mount before any model IO."""
from __future__ import annotations

import http.client
import json
import os
import re
import secrets
import tempfile
from dataclasses import dataclass
from pathlib import Path

import pod_ports

VOLUME_ID = "cmxxeunli000007kx7du8h9ye"
VOLUME_NAME = "limited_lime_tiglon"
DIRECTORY = "aicc-models-v1"
HELP = (f"ตรวจ Storage ใน Runpod Console และสิทธิ์อ่าน/เขียน หากใช้ Global ให้แนบ {VOLUME_NAME} ({VOLUME_ID}) "
        "ห้ามสร้าง mount ด้วย mkdir หากตั้งใจใช้ดิสก์ชั่วคราวให้ใช้ AICC_STORAGE=ephemeral เฉพาะตอนติดตั้ง")
NETWORK_FS = {"nfs", "nfs4", "fuse.juicefs", "ceph", "beegfs", "lustre"}
LABELS = {"global": "Global Volume", "network": "Network Volume", "ephemeral": "ดิสก์ชั่วคราวใน Pod"}


def requested(env, *, maintenance=False):
    mode = env.get("AICC_STORAGE") or "auto"
    if mode == "local":
        mode = "ephemeral"
    if mode not in (*LABELS, "auto"):
        raise ValueError("AICC_STORAGE ต้องเป็น auto, global, network หรือ ephemeral")
    if maintenance:
        if mode == "ephemeral":
            raise ValueError("คำสั่งตรวจและย้ายต้องใช้ Volume ระบุ AICC_STORAGE=global หรือ network")
        if mode == "auto":
            return "global"
    return mode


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
    hint = ("ตรวจสิทธิ์อ่าน GET /v2/pods/{id} ของ Pod นี้ผ่าน RUNPOD_API_KEY หรือ AICC_RUNPOD_READ_KEY "
            "ถ้าตั้งใจติดตั้งบนดิสก์ชั่วคราวโดยไม่ตรวจ Volume ให้ระบุ --local")
    if not key:
        raise ValueError("ไม่มี RUNPOD_API_KEY " + hint)
    try:
        data = json.loads(pod_ports.request("api.runpod.io", "/v2/pods/" + pod, key))
    except (OSError, http.client.HTTPException, ValueError, RuntimeError) as exc:
        # The response includes secrets. Never log the body, headers or an arbitrary exception.
        code = str(exc) if re.fullmatch(r"HTTP \d{3}", str(exc)) else type(exc).__name__
        raise RuntimeError(f"ตรวจรายการ Volume ผ่าน Runpod ไม่ได้ ({code}) {hint}") from None
    if not isinstance(data, dict) or data.get("id") != pod or not isinstance(data.get("mounts"), dict):
        raise ValueError("Runpod API ไม่ยืนยัน Pod และ mounts ของเครื่องนี้")
    return data["mounts"]


def select(local, spec, table, env):
    mode = requested(env)
    if mode == "ephemeral":
        return PodDisk(local)
    for key in ("global", "network", "external"):
        if key in spec and (not isinstance(spec[key], list) or not all(isinstance(n, dict) for n in spec[key])):
            raise ValueError("Runpod ส่งรายการ mount ไม่ถูกต้อง")
    globals_ = spec.get("global", [])
    networks = spec.get("network", [])
    if mode == "auto":
        if "persistent" in spec and not isinstance(spec["persistent"], dict):
            raise ValueError("Runpod ส่งข้อมูล persistent disk ไม่ถูกต้อง")
        if globals_:
            mode = "global"
        elif networks:
            mode = "network"
        else:
            # An empty, authenticated attachment list is different from a failed API request.
            # Refuse contradictory evidence, including a still-mounted or explicitly pinned volume.
            if (spec.get("external") or spec.keys() - {"persistent", "global", "network", "external"}
                    or env.get("RUNPOD_VOLUME_ID") or env.get("AICC_VOLUME") or env.get("AICC_WRITER_POD")
                    or any(m.fs in NETWORK_FS or (m.fs.startswith("fuse") and m.fs != "fuse.overlayfs")
                           or VOLUME_ID in m.source for m in table.values())):
                raise ValueError("รายการ Volume ไม่ตรงกับ Pod ตรวจการแนบหรือเลือกพื้นที่เอง")
            print("Runpod ยืนยันว่าไม่มี Global หรือ Network Volume")
            return PodDisk(local)
    if mode == "global":
        if len(globals_) != 1 or globals_[0].get("volumeId") != VOLUME_ID:
            raise ValueError("ไม่พบ Global Volume ที่ตรงกับ " + VOLUME_ID)
        item = globals_[0]
        raw = item.get("path")
        if raw is None:
            # The Global path is optional. Never infer it from a conventional folder name.
            matches = [p for p, m in table.items() if re.search(
                rf"(?<![A-Za-z0-9]){VOLUME_ID}(?![A-Za-z0-9])", m.source)]
            if len(matches) != 1:
                raise ValueError("API ไม่คืน path และระบุ mount จาก Volume ID ไม่ได้ ตรวจ mount path ตอน Deploy")
            raw = str(matches[0])
    else:
        if not networks:
            raise ValueError("ไม่ได้แนบ Network Volume")
        chosen = [n for n in networks if not env.get("AICC_VOLUME") or n.get("path") == env["AICC_VOLUME"]]
        if len(chosen) != 1:
            raise ValueError("เลือก Network Volume หนึ่งชุดโดยกำหนด AICC_VOLUME ให้ตรงกับ mount จริง")
        item = chosen[0]
        volume_id = item.get("volumeId")
        if not isinstance(volume_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,96}", volume_id):
            raise ValueError("ไม่มี Network Volume ID ที่ตรวจสอบได้")
        if len(networks) == 1 and env.get("RUNPOD_VOLUME_ID") and env["RUNPOD_VOLUME_ID"] != volume_id:
            raise ValueError("Network Volume ID ไม่ตรงกับ RUNPOD_VOLUME_ID")
        raw = item.get("path")
    if not isinstance(raw, str) or not raw.startswith("/") or any(ord(c) < 32 for c in raw):
        raise ValueError("mount path ไม่ถูกต้อง")
    path = Path(raw)
    if env.get("AICC_VOLUME") and Path(env["AICC_VOLUME"]) != path:
        raise ValueError("AICC_VOLUME ไม่ตรงกับ mount ของ Runpod เอาตัวแปรนี้ออก")
    if (path not in table or path == Path("/") or path.resolve() != path or
            path.is_relative_to(local) or local.is_relative_to(path)):
        raise ValueError("ไม่พบ mount จริงแยกจากดิสก์ Pod ตรงกับ Runpod API")
    mount = table[path]
    if (mount.readonly or mount.fs in {"overlay", "tmpfs", "ramfs", "proc", "sysfs", "devtmpfs",
                                      "ext4", "xfs", "btrfs"} or mode == "global" and mount.fs in NETWORK_FS):
        raise ValueError("mount อ่านอย่างเดียวหรือเป็นดิสก์ชนิดอื่น")
    if (any(n.get("path") == raw and n is not item for n in globals_ + networks)
            or any(p.is_relative_to(path / DIRECTORY) for p in table)):
        raise ValueError("พบ mount ซ้อนหรือชนกับ Volume อื่น")
    if mode == "network":
        return Volume(path, mount, (path,), mode=mode, volume_id=volume_id)
    networks = [Path(n["path"]) for n in networks if isinstance(n.get("path"), str)]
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
    mode: str = "global"
    volume_id: str = VOLUME_ID

    @property
    def directory(self):
        return self.path / DIRECTORY

    def check_live(self):
        table = mounts()
        if table.get(self.path) != self.mount or any(p.is_relative_to(self.directory) for p in table):
            raise RuntimeError("Volume หลุดหรือ mount เปลี่ยนระหว่างทำงาน")

    def check(self, *, initializing=False):
        self.check_live()
        if not initializing and not self.directory.is_dir():
            raise RuntimeError("อ่านโฟลเดอร์ Volume ไม่ได้ หยุดการดาวน์โหลด")
        if self.path.resolve() != self.path or self.directory.resolve() != self.directory:
            raise RuntimeError("Volume มี symlink ในตำแหน่งจัดเก็บ")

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
        print(f"{LABELS[self.mode]} {self.volume_id} • {self.path} • mount {self.mount.number} อ่าน/เขียนและอ่านกลับผ่าน")


@dataclass(frozen=True)
class PodDisk:
    # The runtime file itself is the only copy. No volume directory, remote receipt or second upload.
    path: Path
    mode = "ephemeral"
    networks = ()
    directory = None

    def check(self):
        if (not self.path.is_absolute() or len(self.path.parts) < 3 or not self.path.is_dir()
                or self.path.resolve() != self.path
                or any(m != Path("/") and (self.path.is_relative_to(m) or m.is_relative_to(self.path))
                       for m in mounts())):
            raise ValueError("ต้องใช้ดิสก์ใน Pod นอกทุก Volume")

    check_live = check

    def probe(self):
        self.check()
        data = secrets.token_bytes(32)
        with tempfile.NamedTemporaryFile(dir=self.path) as fp:
            fp.write(data)
            fp.flush()
            if Path(fp.name).read_bytes() != data:
                raise OSError("อ่านข้อมูลทดสอบจากดิสก์ใน Pod ไม่ตรง")
        print(f"⚠ ใช้ดิสก์ชั่วคราวใน Pod เท่านั้น {self.path} โมเดลอาจหายเมื่อหยุดหรือเปลี่ยน Pod", flush=True)


def binding(volume):
    if volume.mode == "ephemeral":
        return dict(mode=volume.mode, connected=False)
    return dict(mode=volume.mode, connected=True, volumeId=volume.volume_id,
                mountPath=str(volume.path), mountId=volume.mount.number)


def check_runtime(local, state):
    mode = state.get("mode")
    if mode not in LABELS or requested(os.environ) not in ("auto", mode):
        raise RuntimeError("พื้นที่จัดเก็บไม่ตรงกับรอบติดตั้ง")
    if mode == "ephemeral":
        if state.get("connected") or state.get("mountId") or state.get("volumeId"):
            raise RuntimeError("สถานะดิสก์ Pod ไม่ถูกต้อง")
        PodDisk(local).check()
        return
    mount = mounts().get(Path(state.get("mountPath", "/")))
    if (state.get("mountPath") in (None, "", "/") or not mount or mount.readonly or mount.number != state.get("mountId") or not state.get("connected")
            or not state.get("volumeId") or (mode == "global" and state["volumeId"] != VOLUME_ID)):
        raise RuntimeError("Volume หลุดหรือเปลี่ยนไปก่อนเริ่มบริการ")


def connect(local, *, maintenance=False, expected=None):
    mode = requested(os.environ, maintenance=maintenance)
    # Explicit local operation needs no account read permission or control-plane request.
    spec = {} if mode == "ephemeral" else attachment(os.environ)
    volume = select(local, spec, mounts(), {**os.environ, "AICC_STORAGE": mode})
    if expected is not None and binding(volume) != expected:
        raise RuntimeError("พื้นที่จัดเก็บเปลี่ยนระหว่างติดตั้ง หยุดก่อนดาวน์โหลด")
    volume.probe()
    return volume
