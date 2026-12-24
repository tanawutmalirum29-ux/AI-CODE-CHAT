"""CPU-only HTTP fixture. Compare the same harness against two worktrees.

PYTHONPATH=runpod:runpod/bridge:runpod/bridge/test python -m pytest -qs runpod/benchmark/residency.py
Set BASELINE=1 to model the old post-smoke shutdown. No synthetic GPU numbers.
"""
import json
import os
import resource
import time

from fastapi.testclient import TestClient
from test_duo import duo, rig, HEAD, AUTH, submit, done


def test_measure(duo):
    app, _, requests = duo
    mali = app.state.service.mali
    rows = {}
    body = {"model":"qwen4-prompt", "messages":[{"role":"user","content":"สวัสดีครับ"}]}
    start = time.monotonic()
    with TestClient(app) as client:
        def greet(n):
            t = time.monotonic()
            path = "/v1/chat/jobs"
            job = path + "/" + client.post(path, headers={**HEAD, "Idempotency-Key": f"fixture-{n}"}, json=body).json()["id"]
            while True:
                state = client.get(job, headers=AUTH).json()
                assert state["status"] != "failed" and time.monotonic()-t < 10
                if state["cursor"]:
                    break
                time.sleep(.005)
            first = time.monotonic()-t
            assert "[DONE]" in client.get(job+"/events/0",headers=AUTH).text
            return round(first, 4)
        greet(0)  # stand-in for smoke inference
        rows["load_s"] = mali.gpu.metrics.get("loadSeconds")
        if os.getenv("BASELINE") == "1":
            client.portal.call(mali.sleep)
        rows["startup_s"] = round(time.monotonic()-start,4)
        rows["first_delta_s"] = greet(1)
        rows["next_delta_s"] = greet(2)
        rows["reloads_before_image"] = len({json.loads(x)[0] for x in requests.read_text().splitlines()})-1
        t = time.monotonic()
        assert done(client,submit(client).json()["id"])["status"] == "completed"
        greet(3)
        rows["chat_image_chat_s"] = round(time.monotonic()-t,4)
        rows["test_runner_peak_rss_kib"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        print(json.dumps(dict(cpu_fixture=True, **rows, model_tps=None, peak_vram=None, gpu_cost_saved=None)))
