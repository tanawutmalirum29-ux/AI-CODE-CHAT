"""Local, explicit opt-in Mali TTFT and completion measurements on a private Pod."""
import argparse
import json
import math
import os
import time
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
    return {"case": label, "ready_before": warm, "receipt_seconds": round(receipt-start, 4),
            "first_text_seconds": round(first-start, 4), "total_seconds": round(finish-start, 4),
            "finish_reason": reason, "max_tokens": limit,
            "timings": {k: measured(timings.get(k)) for k in
                        ("prompt_n", "prompt_per_second", "predicted_n", "predicted_per_second")}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--plan", action="store_true")
    mode.add_argument("--run", action="store_true", help="Submit real jobs to the local authenticated Bridge")
    parser.add_argument("--port", type=int, default=8001)
    parser.add_argument("--repeat", type=int, default=3)
    args = parser.parse_args()
    if not (1 <= args.port <= 65535 and 1 <= args.repeat <= 20):
        parser.error("Invalid port or repeat count (1–20)")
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
                print(json.dumps({"round": run + 1, **measure(client, case)}), flush=True)


if __name__ == "__main__":
    main()
