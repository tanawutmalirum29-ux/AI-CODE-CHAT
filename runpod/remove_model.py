"""Plan local model removal under the installer's per-Pod lock."""
import json
from pathlib import Path
import re

import storage


def ollama_files(root, name):
    """Keep blobs referenced by any other Ollama tag in this model store."""
    spec = json.loads((storage.HERE / f"manifests/{name}.json").read_text())
    tag = storage.checked(root, spec["path"])
    store = storage.checked(root, spec["path"].split("/manifests/")[0])
    tags = {tag}
    if name == "vl":
        tags.add(storage.checked(store, "manifests/registry.ollama.ai/library/wut-friend/latest"))
    keep = set()
    for entry in (store / "manifests").rglob("*"):
        if entry.is_symlink():
            raise ValueError("พบ symlink ในรายการโมเดล Ollama")
        if entry in tags or entry.is_dir():
            continue
        if not entry.is_file():
            raise ValueError("ไฟล์รายการโมเดล Ollama ไม่ถูกต้อง")
        try:
            data = json.loads(entry.read_text())
            for layer in [data["config"], *data["layers"]]:
                digest = layer["digest"]
                if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
                    raise ValueError
                keep.add(store / "blobs" / digest.replace(":", "-"))
        except (ValueError, KeyError, TypeError) as exc:
            raise ValueError(f"ตรวจไฟล์ที่ใช้ร่วมกับโมเดล Ollama อื่นไม่ได้ที่ {entry}") from exc
    return tags, keep


def plan(root, old, new):
    """Select only known files. Never interpret a user-supplied model name as a path."""
    assets = storage.catalog()
    if old not in {*assets, "video", "combo"}:
        raise ValueError("AICC_REMOVE ต้องเป็น 14, 32, vl, image, combo, video, wan หรือ hyperswap")
    keep = set() if new == "remove" else set(storage.selection(new))
    remove = set(storage.selection(old)) - keep
    if not remove:
        print("เก็บโมเดลเดิมไว้เพราะชุดใหม่ใช้ไฟล์ชุดเดียวกัน")
        return []
    protected = {storage.checked(root, asset.path) for name in keep for asset in assets[name]}
    files, tags = set(), set()
    for name in remove:
        if name in ("14", "32", "vl"):
            native, shared = ollama_files(root, name)
            tags.update(native)
            protected.update(shared)
        for asset in assets[name]:
            files.add(storage.checked(root, asset.path))
    targets = sorted(tags)
    for path in sorted(files - protected):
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
