"""Read-only comparison for a pinned asset. No volume writes or paid provisioning."""
from argparse import ArgumentParser
import contextlib
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import storage
import qwen_download as http


def cost(seconds, rate, disk, a, b):
    return dict(gpu_usd=seconds * rate / 3600 if rate is not None else None,
                disk_usd=disk * .10 * seconds / (730 * 3600) if disk is not None else None,
                operations_usd=(a*.005 + b*.0005)/1000 if None not in (a,b) else None)


def measure(source, asset, target=None):
    digest = hashlib.sha256()
    size = 0
    start = time.monotonic()
    with source.open("rb") as stream, target.open("xb") if target else contextlib.nullcontext() as out:
        while block := stream.read(http.CHUNK):
            size += len(block)
            if size > asset.size:
                raise ValueError("oversized source")
            digest.update(block)
            if out:
                out.write(block)
        if out:
            out.flush()
            os.fsync(out.fileno())
    if size != asset.size or digest.hexdigest() != asset.sha256:
        raise ValueError("SHA-256 / size mismatch")
    return time.monotonic()-start


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("group", choices=list(storage.catalog()))
    parser.add_argument("--method", choices=("origin", "direct", "stage"), required=True)
    parser.add_argument("--local", type=Path, default=Path("/opt/aicc"))
    parser.add_argument("--source", type=Path)
    parser.add_argument("--rate", type=float)
    parser.add_argument("--disk-gb", type=float)
    parser.add_argument("--class-a", type=int)
    parser.add_argument("--class-b", type=int)
    args = parser.parse_args()
    asset = max(storage.catalog()[args.group], key=lambda a: a.size)
    if args.method != "origin" and not args.source:
        parser.error("ระบุ --source เป็นไฟล์ที่ต้องการอ่าน")
    if args.method == "direct":
        seconds = measure(args.source, asset)
    else:
        if any(m != Path("/") and args.local.resolve().is_relative_to(m) for m in storage.mounts()):
            parser.error("--local ต้องเป็น container disk")
        http.check_space(args.local, asset.size, 2*http.GIB)
        with tempfile.TemporaryDirectory(dir=args.local) as folder:
            target = Path(folder) / "file"
            if args.method == "origin":
                token = os.environ.get("HF_TOKEN", "") if asset.url.startswith("https://huggingface.co/") else ""
                start = time.monotonic()
                http.download(target, token, lambda *_: None, asset)
                seconds = time.monotonic()-start
            else:
                seconds = measure(args.source, asset, target)
    print(json.dumps(dict(group=args.group, method=args.method, bytes=asset.size, seconds=seconds,
                          MB_s=asset.size/seconds/1e6, **cost(seconds, args.rate, args.disk_gb,
                                                            args.class_a, args.class_b))))


if __name__ == "__main__":
    main()
