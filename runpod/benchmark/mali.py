"""Local, explicit opt-in Mali TTFT and completion measurements on a private Pod."""
import argparse
import json
import math
import os
import time
import sys
import threading
from pathlib import Path
import uuid

import httpx

CASES = (
    ("greeting", "สวัสดีครับ", 64),
    ("prompt", "เขียนพรอมป์ภาษาอังกฤษประมาณ 60 คำ สำหรับภาพแมวส้มในสวนหลังฝนตก", 192),
)


def measured(value):
    return value if type(value) in (float, int) and math.isfinite(value) and value >= 0 else None


def measure(client, case):
    label, message, limit = case
    data = {"model": "qwen4-prompt", "messages": [{"role": "user", "content": message}],
            "temperature": 0, "max_tokens": limit, "stream": True}
    before = client.get("/v1/diagnostics?live=1").raise_for_status().json()["gpuManager"]
    warm = any(row["model"] == data["model"] and row["state"] == "READY" for row in before["models"])
    start = time.monotonic()
    reply = client.post("/v1/chat/jobs", headers={"Idempotency-Key": str(uuid.uuid4())}, json=data)
    job = "/v1/chat/jobs/" + str(uuid.UUID(reply.raise_for_status().json()["id"]))
    receipt = time.monotonic()
    first = finish = None
    timings = {}
    reason = None
    try:
        with client.stream("GET", job + "/events/0") as response:
            response.raise_for_status()
            for line in response.iter_lines():
                if not line.startswith("data:"):
                    continue
                payload = line[5:].strip()
                if payload == "[DONE]":
                    finish = time.monotonic()
                    break
                frame = json.loads(payload)
                if frame.get("error"):
                    raise RuntimeError("Chat job failed")
                if frame.get("timings"):
                    timings.update(frame["timings"])
                for choice in frame.get("choices", []):
                    if first is None and (choice.get("delta") or {}).get("content"):
                        first = time.monotonic()
                    if choice.get("finish_reason") in {"length", "stop"}:
                        reason = choice["finish_reason"]
        if first is None or finish is None or client.get(job).raise_for_status().json()["status"] != "completed":
            raise RuntimeError("No completed text stream")
    finally:
        if finish is None:
            try:
                client.delete(job, timeout=10)
            except httpx.HTTPError:
                pass  # The server also expires unwatched jobs.
    after = client.get("/v1/diagnostics?live=1").raise_for_status().json()["gpuManager"]
    loads = measured(after.get("loadCount"))
    prior = measured(before.get("loadCount", 0))
    return {"startup_seconds":measured(after.get("startupSeconds")), "context":measured(after.get("context")),
            "last_load_seconds":measured(after.get("loadSeconds")), "last_switch_seconds":measured(after.get("switchSeconds")),
            "loads_during_job":loads-prior if prior is not None and loads is not None and loads>=prior else None,
            "case": label, "ready_before": warm, "receipt_seconds": round(receipt-start, 4),
            "first_text_seconds": round(first-start, 4), "total_seconds": round(finish-start, 4),
            "finish_reason": reason, "max_tokens": limit,
            "timings": {k: measured(timings.get(k)) for k in
                        ("prompt_n", "prompt_per_second", "predicted_n", "predicted_per_second")}}


def sampled_run(client, case):
    # Local Pod only. Sampling is out of band so it cannot block SSE reads.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
    try:
        from resource_manager import gpu_info, memory_info
    finally:
        sys.path.pop(0)
    stop = threading.Event()
    peaks = {"sampled_peak_ram_bytes":None, "sampled_peak_vram_mib":None}
    def sample():
        while True:
            gpu, ram = gpu_info("0"), memory_info()
            for key, value in (("sampled_peak_ram_bytes",ram.get("usedBytes")),
                               ("sampled_peak_vram_mib",gpu.get("memoryUsedMiB"))):
                if measured(value) is not None:
                    peaks[key] = max(peaks[key] or 0, value)
            if stop.wait(1):
                break
    thread=threading.Thread(target=sample,daemon=True)
    thread.start()
    try:
        row=measure(client, case)
    finally:
        stop.set()
        thread.join()
    return {**row, **peaks}


def compare(before, after, rate):
    # Compare the same messages only. Do not count overlapping load/switch
    # times twice or extrapolate from CPU fixtures to a paid GPU.
    key=lambda r: (r.get("case"),r.get("round"),r.get("max_tokens"),r.get("context"))
    if not before or list(map(key,before)) != list(map(key,after)):
        raise ValueError("Different benchmark cases, rounds or context")
    for row in [*before,*after]:
        if (row.get("case") not in {c[0] for c in CASES} or not row.get("context") or
                measured(row.get("total_seconds")) is None or measured(row.get("sampled_peak_vram_mib")) is None):
            raise ValueError("Expected completed Pod measurements with observed VRAM")
    if measured(rate) is None:
        raise ValueError("Expected an hourly rate")
    delta=sum(r["total_seconds"] for r in before)-sum(r["total_seconds"] for r in after)
    return {"jobs":len(before),"job_seconds_saved":round(delta,4),"estimated_job_cost_saved":round(delta*rate/3600,6)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--plan", action="store_true")
    mode.add_argument("--run", action="store_true", help="Submit real jobs to the local authenticated Bridge")
    mode.add_argument("--compare", nargs=2, metavar=("BEFORE","AFTER"), type=Path)
    parser.add_argument("--hourly-rate", type=float)
    parser.add_argument("--port", type=int, default=8001)
    parser.add_argument("--repeat", type=int, default=3)
    args = parser.parse_args()
    if not (1 <= args.port <= 65535 and 1 <= args.repeat <= 20):
        parser.error("Invalid port or repeat count (1–20)")
    if args.compare:
        rows=[[json.loads(line) for line in path.read_text().splitlines() if line.strip()] for path in args.compare]
        print(json.dumps(compare(*rows,args.hourly_rate)))
        return
    if not args.run:
        print(json.dumps({"measurement_status": "not_run", "cases": [c[0] for c in CASES],
                          "planned_jobs": args.repeat * len(CASES)}))
        return
    key = os.environ.get("IMAGE_API_KEY", "").strip()
    if not key:
        parser.error("Set IMAGE_API_KEY for the private Pod")
    with httpx.Client(base_url=f"http://127.0.0.1:{args.port}", timeout=45, trust_env=False,
                      follow_redirects=False, headers={"Authorization": "Bearer " + key}) as client:
        for run in range(args.repeat):
            for case in CASES:
                print(json.dumps({"round": run + 1, **sampled_run(client, case)}), flush=True)


if __name__ == "__main__":
    main()
