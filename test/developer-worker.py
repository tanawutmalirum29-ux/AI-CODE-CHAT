"""A real worker process with an offline repository and scripted tool decisions."""
import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runpod" / "coder"))
from worker import Run, Site


def checkout(root, *_):
    work = root / "project"
    work.mkdir()
    return work


class Decisions:
    def __init__(self, stage):
        self.actions = iter([
            [("plan", {"steps": "Add function\nTest", "architecture": "CommonJS"}),
             ("write", {"path": "math.js", "content": "exports.add=(a,b)=>a+b;"})],
            [("write", {"path": "math.test.js", "content":
                "require('node:assert').strictEqual(require('./math').add(3,2),5);"})],
            [("run", {"command": "node --test"}),
             ("finish", {"summary": "Tested add()", "risks": "Review CI"})]
        ][stage])

    def complete(self, messages, tools, cancel):
        action = next(self.actions, None)
        if action:
            return *action, None
        print("checkpoint reached", flush=True)
        while True:
            cancel()
            time.sleep(0.05)

    def abort(self):
        pass


cfg = json.load(sys.stdin)
site = Site(cfg["origin"], cfg["secret"])
claim = site.call("claim", model=cfg["model"], gpu="CPU", context=8192)
assert len(claim["data"].get("files", [])) == cfg["stage"]
Run(site, Decisions(cfg["stage"]), claim["job"]).run(Path(cfg["root"]), claim["data"], checkout)
