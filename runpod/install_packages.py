"""Keep long pip installations observable without disclosing URLs or tokens."""
from pathlib import Path
import os
import re
import subprocess
import sys
import time


def activity(pid):
    root = Path(f"/proc/{pid}")
    detail = ""
    try:
        for fd in (root / "fd").iterdir():
            try:
                name = fd.readlink().name
            except OSError:
                continue
            if re.fullmatch(r"[a-zA-Z0-9_.+-]+\.whl", name):
                detail = " " + name.split("-")[0]
                break
        for line in (root / "io").read_text().splitlines():
            if line.startswith("syscw:"):
                detail += f" | write calls {int(line.split()[1])}"
    except OSError:
        pass
    return detail


def monitor(name, command, interval=15):
    start = time.monotonic()
    with subprocess.Popen(command) as child:
        while True:
            try:
                return child.wait(timeout=interval)
            except subprocess.TimeoutExpired:
                seconds = int(time.monotonic() - start)
                print(f"[pip] {name}{activity(child.pid)} | {seconds}s", flush=True)


if __name__ == "__main__":
    name, python, *requirements = sys.argv[1:]
    wheels = []
    if name == "bridge":
        import storage
        asset = storage.catalog()["moderation"][0]
        wheel = storage.model_path(Path(os.environ["AICC_LOCAL_ROOT"]), asset)
        # model_path checks the alias against the pinned mount and receipt.
        if not wheel.is_symlink() and not storage.http.verified(wheel, lambda *_: None, asset):
            sys.exit("ตรวจแพ็กเกจโมเดล OpenNSFW ไม่ผ่าน เรียก install.sh ใหม่")
        wheels.append(str(wheel))
    sys.exit(monitor(name, [python, "-m", "pip", "install", "--retries", "5",
                            "--no-compile", *wheels, *(part for req in requirements for part in ("-r", req))]))
