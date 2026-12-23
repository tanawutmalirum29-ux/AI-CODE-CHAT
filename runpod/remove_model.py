"""Plan local model removal under the installer's per-Pod lock."""
import json
from pathlib import Path
import re

import storage


# Only these two blobs were exclusive to the old pinned vision model.
OLD_VISION_CONFIG = "sha256:a7883af4485ad6b6819d7bc6c708fa93666b8dcdf3ffd0cb5e5f23846d51cc9b"
OLD_VISION_WEIGHT = "sha256:0ad33f4e726b2ab806cc68f97990fe6bfc24e018bf2a6e96aae5f3928a6843b9"


def retired_vision(store):
    tag = storage.checked(store, "manifests/registry.ollama.ai/huihui_ai/qwen3-vl-abliterated/8b-instruct")
    tags = set()
    if tag.exists():
        data = json.loads(tag.read_text())
        if (data["config"]["digest"] == OLD_VISION_CONFIG and
                any(layer["digest"] == OLD_VISION_WEIGHT for layer in data["layers"])):
            tags.add(tag)
    blobs = {storage.checked(store, "blobs/" + digest.replace(":", "-"))
             for digest in (OLD_VISION_CONFIG, OLD_VISION_WEIGHT)}
    return tags, blobs


def entries(path):
    # Do not silently ignore a directory we can't read when deciding what to delete.
    for entry in path.iterdir():
        if entry.is_symlink():
            raise ValueError("พบ symlink ในรายการโมเดล Ollama")
        if entry.is_dir():
            yield from entries(entry)
        else:
            yield entry


def shared_blobs(store, tags):
    """Keep blobs referenced by any other Ollama tag in this model store."""
    manifests = storage.checked(store, "manifests")
    keep = set()
    if not manifests.exists():
        return keep
    for entry in entries(manifests):
        if entry in tags:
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
    return keep


def plan(root, old, new):
    """Select only known files. Never interpret a user-supplied model name as a path."""
    assets = storage.catalog()
    if old not in {*assets, "video", "combo", "duo"}:
        raise ValueError("AICC_REMOVE ต้องเป็น 14, 32, vl, image, combo, duo, video, wan หรือ hyperswap")
    keep = set() if new == "remove" else set(storage.selection(new))
    remove = set(storage.selection(old)) - keep
    if not remove:
        print("เก็บโมเดลเดิมไว้เพราะชุดใหม่ใช้ไฟล์ชุดเดียวกัน")
        return []
    protected = {storage.checked(root, asset.path) for name in keep for asset in assets[name]}
    files, tags = set(), set()
    for name in remove:
        if name in ("14", "32", "vl"):
            spec = json.loads((storage.HERE / f"manifests/{name}.json").read_text())
            store = storage.checked(root, spec["path"].split("/manifests/")[0])
            tags.add(storage.checked(root, spec["path"]))
            if name == "vl":
                tags.add(storage.checked(store, "manifests/registry.ollama.ai/library/wut-friend/latest"))
                retired, blobs = retired_vision(store)
                tags.update(retired)
                files.update(blobs)
            protected.update(shared_blobs(store, tags))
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


def retire_vision(root):
    """Called under the installer lock only after the replacement API is ready."""
    store = storage.checked(root, "runpod/vision-friend/models")
    tags, blobs = retired_vision(store)
    files = local_files(root, tags, blobs - shared_blobs(store, tags))
    for path in files:
        path.unlink()
    if files:
        print(f"ลบไฟล์แชทภาพรุ่นเก่าใน Pod แล้ว {len(files)} ไฟล์")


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
