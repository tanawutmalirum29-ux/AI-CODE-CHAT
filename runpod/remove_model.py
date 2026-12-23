"""Plan local model removal under the installer's per-Pod lock."""
from pathlib import Path

import storage


def plan(root, old, new):
    """Select only known files. Never interpret a user-supplied model name as a path."""
    assets = storage.catalog()
    if old in ("14", "32", "vl", "combo", "mali4", "mali17", "mali06", "mali4u"):
        raise ValueError("ใช้ --clean-retired พร้อมตรวจรายการและยืนยันก่อนลบไฟล์รุ่นเก่า")
    if old not in {*assets, "video", "duo"}:
        raise ValueError("AICC_REMOVE ต้องเป็น ชื่อชุดที่ยังเปิดใช้งาน")
    keep = set() if new == "remove" else set(storage.selection(new))
    remove = set(storage.selection(old)) - keep
    if not remove:
        print("เก็บโมเดลเดิมไว้เพราะชุดใหม่ใช้ไฟล์ชุดเดียวกัน")
        return []
    protected = {storage.checked(root, asset.path) for name in keep for asset in assets[name]}
    files, tags = set(), set()
    for name in remove:
        for asset in assets[name]:
            files.add(storage.checked(root, asset.path))
    return local_files(root, tags, files - protected - tags)


def local_files(root, tags, files):
    targets = sorted(tags)
    for path in sorted(files):
        targets.extend([path, path.with_name(path.name + ".part"), path.with_name(path.name + ".part.ranges")])
    selected = []
    for path in targets:
        if not path.is_relative_to(root) or path.resolve() != path or path.is_symlink():
            raise ValueError(f"ไม่ลบไฟล์ผ่าน symlink หรือพาธนอก Pod {path}")
        if path.exists():
            if not path.is_file() or path.stat().st_dev != root.stat().st_dev:
                raise ValueError(f"ไม่ใช่ไฟล์บนดิสก์ใน Pod {path}")
            selected.append(path)
    return selected


def cleanup(root, old, new, *, apply=False):
    paths = plan(root, old, new)
    size = sum(info.st_blocks * 512 for info in map(Path.stat, paths) if info.st_nlink == 1)
    if apply:
        for path in paths:
            path.unlink()
        print(f"ลบไฟล์ชุด {old} ใน Pod แล้ว {len(paths)} ไฟล์ ไม่ลบ Pod หรือแคชบน Volume")
    else:
        print(f"จะลบไฟล์ชุด {old} ใน Pod {len(paths)} ไฟล์ คืนพื้นที่ประมาณ {size / 1024**3:.2f} GiB")
        for path in paths:
            print(" ", path)
    return size
