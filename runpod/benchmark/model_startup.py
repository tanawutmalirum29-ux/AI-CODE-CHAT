"""Offline Duo staging comparison. Uses only generated data and temporary roots.

Run this script with --baseline /path/to/baseline/runpod to compare two
trusted checkouts. No RunPod, GPU, credentials or real model files required.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parents[1]


def session(root, code, mib, runs):
    sys.path.insert(0, str(code))
    import global_volume as gv
    import storage
    mount = root / "workspace"
    objects = mount / gv.DIRECTORY
    objects.mkdir(parents=True, exist_ok=True)
    fd = os.open(mount, os.O_RDONLY)
    try:
        number = int(next(s.split()[1] for s in Path(f"/proc/self/fdinfo/{fd}").read_text().splitlines()
                          if s.startswith("mnt_id:")))
    finally:
        os.close(fd)
    entry = gv.Mount(number, "fuse", "offline-fixture", False)
    gv.mounts = lambda: {mount: entry}
    volume = gv.Volume(mount, entry, "offline-measurement")
    # Use the real catalog's six paths and relative sizes, with synthetic contents.
    catalog = storage.catalog()
    groups = {g: [] for g in storage.selection("duo")}
    entries = [(g, a) for g in groups for a in catalog[g]]
    total = sum(a.size for _, a in entries)
    budget = mib * 2**20
    left = budget
    for i, (group, item) in enumerate(entries):
        size = left if i == len(entries)-1 else max(1024, int(budget * item.size / total))
        left -= size
        block = hashlib.shake_256(item.path.encode()).digest(2**20)
        sha = hashlib.sha256()
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as f:
            while f.tell() < size:
                data = block[:min(size-f.tell(), len(block))]
                sha.update(data)
                f.write(data)
        dst = objects / f"{sha.hexdigest()}-{size}.model"
        if dst.exists():
            os.unlink(f.name)
        else:
            os.replace(f.name, dst)
        groups[group].append(storage.http.Asset(item.path, size, sha.hexdigest(), item.url))
    def no_download(*args):
        raise AssertionError("unexpected origin download")
    storage.http.download = no_download
    opened = Path.open
    read_bytes = 0
    class Reader:
        def __init__(self, fp):
            self.fp = fp
        def __enter__(self):
            return self
        def __exit__(self, *args):
            self.fp.close()
        def tell(self):
            return self.fp.tell()
        def read(self, n=-1):
            nonlocal read_bytes
            data = self.fp.read(n)
            read_bytes += len(data)
            return data
    def tracked(path, *args, **kwargs):
        file = opened(path, *args, **kwargs)
        return Reader(file) if path.parent == objects and path.suffix == ".model" else file
    Path.open = tracked
    results = []
    for n in range(runs+1):
        with tempfile.TemporaryDirectory(dir=root) as folder:
            local = Path(folder)
            os.environ.update(AICC_LOCAL_ROOT=folder, AICC_STATUS=str(local / "status.json"),
                              AICC_PROFILE="duo", RUNPOD_POD_ID=f"benchmark-{n}")
            read_bytes = 0
            start = time.perf_counter()
            store = storage.Store(local, volume, storage.Report(local), groups)
            storage.prepare(store, "duo", 0)
            elapsed = time.perf_counter() - start
            replicas = sum((local / a.path).stat().st_size for group in groups.values()
                           for a in group if (local / a.path).is_file() and not (local / a.path).is_symlink())
            results.append(dict(seconds=round(elapsed, 6), readBytes=read_bytes, replicaBytes=replicas))
    print(json.dumps(dict(cold=results[0], warm=results[1:],
                          median=statistics.median(row["seconds"] for row in results[1:]))))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--mib", type=int, default=512)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--hourly-rate", type=float, default=float(os.getenv("GPU_HOURLY_RATE", "0")))
    parser.add_argument("--fixture", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if min(args.runs, args.mib) < 1 or not 0 <= args.hourly_rate < math.inf:
        parser.error("provide positive sizes and a nonnegative hourly rate")
    if args.fixture:
        session(args.fixture, args.baseline.resolve(), args.mib, args.runs)
        return
    results = {"fixtureMiB": args.mib, "realGPU": False}
    for label, checkout in (("before", args.baseline), ("after", HERE)):
        with tempfile.TemporaryDirectory() as tmp:
            cmd = [sys.executable, str(Path(__file__).resolve()), "--fixture", tmp,
                   "--baseline", str(checkout.resolve()), "--mib", str(args.mib), "--runs", str(args.runs)]
            env = {"HOME": tmp, "TMPDIR": tmp, "PATH": os.environ["PATH"], "PYTHONDONTWRITEBYTECODE": "1"}
            data = subprocess.check_output(cmd, text=True, env=env, cwd=tmp)
            results[label] = json.loads(data.splitlines()[-1])
    seconds = results["before"]["median"] - results["after"]["median"]
    results.update(savedSeconds=round(seconds, 6), savedHours=seconds/3600)
    if args.hourly_rate:
        results.update(hourlyRate=args.hourly_rate, estimatedSavings=seconds*args.hourly_rate/3600)
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
