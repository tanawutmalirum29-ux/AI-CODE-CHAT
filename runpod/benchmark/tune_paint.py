"""Bounded, opt-in, local paired test. Uses only the operator's existing Bridge."""
import argparse
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import time
from urllib.parse import urlsplit
import uuid

from PIL import Image
from benchmark import BridgeClient, BenchmarkError, MODEL, PROMPTS, SEED, TERMINAL, verify_case_quality
from paint_policy import read_profile, save_profile

ORDER = ("native", "resident", "resident", "native")


def winner(rows):
    if len(rows) != 4 or tuple(r.get("case") for r in rows) != ORDER:
        return None
    if len({r["key"] for r in rows}) != 1 or not re.fullmatch("[a-f0-9]{64}", rows[0]["key"]):
        return None
    for a, b in ((rows[0], rows[1]), (rows[2], rows[3])):
        if a["pixels"] != b["pixels"] or a["seed"] != b["seed"]:
            return None
    if any(not math.isfinite(r["seconds"]) or r["seconds"] <= 0 for r in rows):
        return None
    # Require a win in both orders to avoid promoting a cold-cache artifact.
    return "resident" if all(rows[i]["seconds"] < rows[j]["seconds"] * .95 for i, j in ((1,0),(2,3))) else "native"


def run(base, folder, size, timeout):
    if urlsplit(base).hostname not in ("127.0.0.1", "localhost", "::1"):
        raise BenchmarkError("Run on the worker using its local Bridge")
    client = BridgeClient(base, os.environ["IMAGE_API_KEY"])
    rows = []
    deadline = time.monotonic() + timeout
    active = None
    try:
        if not client.request("GET", "/capabilities").get("paint_performance"):
            raise BenchmarkError("Upgrade the image worker first")
        for i, case in enumerate(ORDER):
            if time.monotonic() >= deadline:
                raise BenchmarkError("Time budget exhausted")
            seed = SEED + i // 2
            body = dict(prompt=PROMPTS["generation"], size=size, model=MODEL, n=1, benchmark_fresh=True, seed=seed, steps=4,
                        cfg_scale=1, performance_mode="stability" if case == "native" else "maximum_speed")
            job = client.request("POST", "/images/jobs", json=body, headers={"Idempotency-Key": "tune-" + uuid.uuid4().hex})
            active = "/images/jobs/" + str(uuid.UUID(job["id"]))
            while job.get("status") not in TERMINAL:
                if time.monotonic() >= deadline:
                    raise BenchmarkError("Time budget exhausted")
                time.sleep(1)
                job = client.request("GET", active)
            path, active = active, None
            if job.get("status") != "completed":
                raise BenchmarkError("Image failed, stopping trials")
            dims = verify_case_quality({"job": job, "size": size})
            m = job["metrics"]
            key = m.get("hardware_profile") or ""
            if (not re.fullmatch("[a-f0-9]{64}", key) or not m.get("fresh_sampling") or not m.get("paint_nodes") or m.get("oom_count") != 0
                    or m.get("co_resident") or not (m.get("stage_seconds") or {}).get("sampling")
                    or (case == "resident" and (not m.get("preload_requested") or m.get("residency") != "full"))):
                raise BenchmarkError("Unverified sampling, residency or memory pressure. No winner applied")
            old = read_profile(folder, key)
            if not old or old.get("oom"):
                raise BenchmarkError("No matching writable local profile, or prior OOM")
            if old.get("trials") == 4:
                return {"winner": old["winner"], "reused": True}
            with Image.open(io.BytesIO(client.request("GET", path + "/content/0"))) as im:
                if im.size != dims or im.format != "PNG":
                    raise BenchmarkError("Unexpected output")
                pixels = hashlib.sha256(im.convert("RGB").tobytes()).hexdigest()
            rows.append(dict(case=case, seed=seed, key=key, pixels=pixels, seconds=m["generation_seconds"]))
        choice = winner(rows)
        if not choice or not save_profile(folder, key, winner=choice, trials=4):
            raise BenchmarkError("Different output pixels or incompatible profile. No choice saved")
        return {"winner": choice, "trials": rows}
    finally:
        try:
            if active:
                client.request("POST", active + "/cancel")
        finally:
            client.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", action="store_true", help="Generate at most four images on this machine")
    parser.add_argument("--size", type=int, choices=(512,768,1024), default=1024)
    parser.add_argument("--seconds", type=int, default=900, choices=range(30,3601), metavar="30..3600")
    parser.add_argument("--base-url", default="http://127.0.0.1:8001/v1")
    parser.add_argument("--profile-dir", type=Path, default=os.getenv("AICC_PAINT_PROFILE_DIR") or os.getenv("IMAGE_JOB_DIR"))
    args = parser.parse_args()
    if not args.run:
        print(json.dumps({"plan_only": True, "order": ORDER, "size": args.size, "max_jobs": 4}))
    elif not args.profile_dir or not os.getenv("IMAGE_API_KEY"):
        parser.error("Set IMAGE_API_KEY and --profile-dir to the worker image job directory")
    else:
        print(json.dumps(run(args.base_url, args.profile_dir, f"{args.size}x{args.size}", args.seconds)))
