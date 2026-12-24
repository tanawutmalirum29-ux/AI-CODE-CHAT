"""Interactive retirement of pinned files, independent of any model installer."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys

import global_volume
import storage


def retired():
    # This list deliberately has no download URLs. Active content always wins.
    rows = json.loads((storage.HERE / "manifests/retired.json").read_text())
    active = [a for assets in storage.catalog().values() for a in assets]
    keep = {a.sha256 for a in active}
    paths = {a.path for a in active}
    return [a for group in rows.values() for a in group
            if a["sha256"] not in keep and a["path"] not in paths]


def signature(info):
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("พบลิงก์หรือไฟล์พิเศษในรายการที่จะลบ")
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def digest(stream):
    value = hashlib.sha256()
    while chunk := stream.read(8 * 1024**2):
        value.update(chunk)
    return value.hexdigest()


def tag_references(store, candidates):
    """An unknown Ollama tag sharing any layer protects that object."""
    directory = store / "manifests"
    if not directory.exists():
        return set()
    protected = set()
    def visit(folder):
        if folder.is_symlink():
            raise ValueError("พบ symlink ในรายการโมเดล")
        for path in folder.iterdir():
            if path.is_symlink():
                raise ValueError("ตรวจ tag ผ่าน symlink ไม่ได้")
            if path.is_dir():
                visit(path)
                continue
            if not path.is_file() or path.stat().st_size > 2**20:
                raise ValueError("ตรวจ tag ไม่ได้")
            data = path.read_bytes()
            actual = hashlib.sha256(data).hexdigest()
            if path in candidates and actual == candidates[path][0]:
                continue
            row = json.loads(data)
            refs = set()
            for item in [row["config"], *row["layers"]]:
                if not re.fullmatch(r"sha256:[0-9a-f]{64}", item["digest"]):
                    raise ValueError("ตรวจ digest ของ Ollama ไม่ได้")
                refs.add(item["digest"][7:])
            # This installer-created alias may include a custom system layer.
            # Offer only the exact project alias referencing a retired weight.
            if (path == directory / "registry.ollama.ai/library/wut-friend/latest"
                    and any(file.parent == store / "blobs" and expected in refs and info[2] > 1024**3
                            for file, (expected, info) in candidates.items())):
                candidates[path] = (actual, signature(path.lstat()))
            else:
                protected.update(refs)
    visit(directory)
    return protected


def plan(volume):
    volume.check()
    result = {}
    rows = retired()
    def consider(path, record):
        if path.resolve() != path or path.is_symlink():
            raise ValueError(f"ไม่ลบผ่าน symlink {path}")
        try:
            info = signature(path.lstat())
        except FileNotFoundError:
            return
        if info[2] == record["size"]:
            result[path] = (record["sha256"], info)

    if volume.mode != "ephemeral":
        by_hash = {a["sha256"]: a for a in rows}
        for path in volume.directory.iterdir():
            match = storage.NAME.fullmatch(path.name)
            if match and (record := by_hash.get(match[1])) and int(match[2]) == record["size"]:
                consider(path,record)
    if volume.mode != "global":
        # Legacy Network and Pod replicas. Do not walk home folders, projects or arbitrary caches.
        for a in rows:
            consider(storage.checked(volume.path, a["path"]), a)
        for folder in ("runpod/story/models", "runpod/vision-friend/models"):
            store = storage.checked(volume.path, folder)
            if any(path.is_relative_to(store) for path in result):
                keep = tag_references(store, result)
                result = {p: row for p, row in result.items() if not (p.is_relative_to(store) and row[0] in keep)}
    return result


@contextlib.contextmanager
def parent(volume, path):
    volume.check()
    if not path.is_relative_to(volume.path) or path.resolve() != path:
        raise ValueError("ตำแหน่งไฟล์เปลี่ยน")
    fd = (os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
          if volume.mode == "ephemeral" else volume.open_directory(path.parent))
    try:
        yield fd
    finally:
        os.close(fd)


def confirm(challenge):
    # The script may come from a pipe. Approval must come from the administrator's terminal.
    with open("/dev/tty", "r", encoding="utf-8") as tty:
        print("พิมพ์", challenge, "เพื่อยืนยันลบถาวร หรือกด Enter เพื่อยกเลิก", flush=True)
        return tty.readline().strip()


def clean(volume, ask=confirm):
    targets = plan(volume)
    print(global_volume.LABELS[volume.mode], getattr(volume, "volume_id", ""), volume.path)
    if not targets:
        print("ไม่พบไฟล์รุ่นเก่าที่เข้าเกณฑ์")
        return 0
    for path, (_, info) in sorted(targets.items()):
        print(f"  {info[2]:,} bytes  {path}")
    print(f"รวม {len(targets)} ไฟล์ {sum(s[2] for _,s in targets.values()):,} bytes")
    print("หยุดใช้งานชุดเก่าบนทุก Pod ก่อนยืนยัน การตรวจ SHA-256 จะอ่านไฟล์ตามรายการหนึ่งรอบ")
    challenge = "DELETE " + secrets.token_hex(4)
    if ask(challenge) != challenge:
        print("ยกเลิก ไม่ลบไฟล์")
        return 0
    with contextlib.ExitStack() as locks:
        for key in sorted({row[0] for row in targets.values()}):
            locks.enter_context(storage.model_lock(key))
        if plan(volume) != targets:
            raise RuntimeError("รายการเปลี่ยนหลังยืนยัน ตรวจใหม่ก่อนลบ")
        for path, (expected, info) in targets.items():
            with parent(volume, path) as fd:
                with os.fdopen(os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd), "rb") as stream:
                    if signature(os.fstat(stream.fileno())) != info or digest(stream) != expected:
                        raise ValueError(f"ไฟล์ไม่ตรงรายการรุ่นเก่า {path}")
        if plan(volume) != targets:
            raise RuntimeError("รายการเปลี่ยนระหว่างอ่าน หยุดก่อนลบ")
        for path, (_, info) in sorted(targets.items(), key=lambda pair: "/manifests/" not in str(pair[0])):
            with parent(volume, path) as fd:
                if signature(os.stat(path.name, dir_fd=fd, follow_symlinks=False)) != info:
                    raise ValueError("ไฟล์เปลี่ยนระหว่างลบ หยุดทันที")
                os.unlink(path.name, dir_fd=fd)
                print("ลบแล้ว", path, flush=True)
    return len(targets)


def main():
    mode = global_volume.requested(os.environ)
    if mode == "auto":
        raise ValueError("ระบุ --local, --network หรือ --global ทีละแห่ง")
    if os.environ.get("AICC_PLAN") == "1":
        print("plan only • clean-retired", mode)
        return
    if mode != "ephemeral" and os.environ.get("AICC_WRITER_POD") not in (None, "", os.environ.get("RUNPOD_POD_ID")):
        raise ValueError("Pod นี้ไม่มีสิทธิ์เขียนคลัง")
    root = Path(os.environ["AICC_LOCAL_ROOT"])
    volume = global_volume.connect(root, maintenance=mode != "ephemeral")
    if volume.mode != mode:
        raise ValueError("ไม่ใช่พื้นที่ที่เลือก")
    clean(volume)


if __name__ == "__main__":
    global_volume.force_pod_disk()
    try:
        main()
    except (ValueError, RuntimeError, OSError, KeyError, TypeError) as exc:
        sys.exit(f"หยุดการล้างไฟล์ ตรวจรายการใน Terminal ก่อนดำเนินการต่อ — {exc}")
