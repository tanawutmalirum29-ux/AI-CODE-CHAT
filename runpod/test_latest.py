"""Real Linux election and terminating simulated installers/servers. No GPU required."""
import os
from pathlib import Path
import subprocess
import sys

import pytest

HERE = Path(__file__).parent


def test_latest_only(tmp_path):
    root = tmp_path / "runpod"
    home = root / "source/runpod"
    home.mkdir(parents=True)
    (tmp_path / "nvidia-smi").write_text("#!/bin/sh\necho 46068\n")
    (tmp_path / "nvidia-smi").chmod(0o700)
    (tmp_path / "nvcc").symlink_to(tmp_path / "nvidia-smi")
    script = (HERE / "install.sh").read_text()
    start = script.index("  # A share worker")
    election = script[start:script.index("  src=", start)]
    shell = 'set -eu\n' + election + '''
export AICC_HOME="$root/source/runpod"
bash "$AICC_HOME/launch.sh" 9>&-
'''
    (home / "launch.sh").write_text('''flock -u 6; exec 6>&-
exec python3 -c 'import signal,time,sys,hashlib
if sys.argv[1]=="image": signal.signal(signal.SIGTERM, signal.SIG_IGN)
print("running "+sys.argv[1],flush=True)
if sys.argv[1]=="duo":
    digest=hashlib.sha256()
    while True:
        digest.update(bytes(1024*1024))
        time.sleep(.02)
time.sleep(40)' "$profile"
''')
    env = dict(os.environ, PATH=f"{tmp_path}:{os.environ['PATH']}", ref="main", root=str(root),
               AICC_LOCAL_ROOT=str(tmp_path), RUNPOD_POD_ID="testpod", AICC_PLAN="0")
    commands = []
    def launch(name, n):
        child = subprocess.Popen(["bash","-c",shell], start_new_session=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env=dict(env, profile=name, AICC_ORDER=str(n), AICC_RUN_ID=f"987654-{n}"))
        commands.append(child)
        return child
    def ready(child):
        for line in child.stdout:
            if line.startswith("running "):
                return line.strip()
        pytest.fail(child.stderr.read())
    outsider = subprocess.Popen([sys.executable,"-c","import time;time.sleep(40)"],cwd=home)
    try:
        for n, name in enumerate(["duo","qwen4","duo","duo","image","video","sulphur","hyperswap","coder"],1):
            assert ready(launch(name, n)) == "running " + name
            if n > 1:
                commands[-2].wait(timeout=3)
        for n in (12, 10, 11):
            launch("image" if n != 12 else "qwen4", n)
        assert ready(commands[-3]) == "running qwen4"
        for proc in (commands[-4], *commands[-2:]):
            proc.wait(timeout=5)
        assert commands[-3].poll() is None and outsider.poll() is None
    finally:
        # Explicitly terminate only this fixture's children.
        for proc in commands:
            if proc.poll() is None:
                os.killpg(proc.pid, 9)  # Isolated process group for this fixture only.
            proc.wait(timeout=3)
        outsider.terminate()
        outsider.wait(timeout=3)
