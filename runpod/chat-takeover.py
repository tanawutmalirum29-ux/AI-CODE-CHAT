#!/usr/bin/env python3
"""Exclusive chat takeover for a dedicated RunPod; never delete persistent files."""
import os
import re
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

port = int(sys.argv[1])
ports = {port, 8000, 8001}
protected = {1, os.getpid()}
p = os.getppid()
while p > 1 and p not in protected:
    protected.add(p)
    try:
        p = int(Path(f"/proc/{p}/stat").read_text().rsplit(")", 1)[1].split()[1])
    except (OSError, ValueError, IndexError):
        break

def identity(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return fields[19] if fields[0] != "Z" else None
    except (OSError, IndexError):
        return None

def listeners(n):
    return subprocess.check_output(
        ["ss", "-H", "-lntp", f"sport = :{n}"], text=True
    ).strip()

def gpu_pids():
    out = subprocess.check_output(
        ["nvidia-smi", "--query-compute-apps=pid", "--format=csv,noheader,nounits"],
        text=True,
    )
    return {int(line.strip()) for line in out.splitlines() if line.strip().isdigit()}

def local_gpu_process(pid):
    # NVIDIA can report host PIDs. Never signal a numeric match blindly.
    try:
        for fd in Path(f"/proc/{pid}/fd").iterdir():
            try:
                if os.readlink(fd).startswith("/dev/nvidia"):
                    return True
            except OSError:
                continue
    except OSError:
        pass
    return False

def targets():
    found = set()
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        try:
            args = (proc / "cmdline").read_bytes().split(b"\0")
            exe = os.path.basename(args[0])
            if (exe == b"ollama" and any(a in (b"serve", b"runner") for a in args[1:])) or any(
                a.endswith((b"/ComfyUI/main.py", b"/runpod/bridge/main.py")) for a in args
            ):
                found.add(int(proc.name))
        except OSError:
            pass
    for n in ports:
        found.update(int(x) for x in re.findall(r"pid=(\d+)", listeners(n)))
    for pid in gpu_pids():
        if local_gpu_process(pid):
            found.add(pid)
    return {pid: stamp for pid in found - protected if (stamp := identity(pid)) is not None}

def stop_service(command):
    try:
        subprocess.run(command, timeout=10, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass

if any("nginx" in listeners(n) for n in ports):
    stop_service(["supervisorctl", "stop", "nginx"])
    stop_service(["service", "nginx", "stop"])
stop_service(["supervisorctl", "stop", "ollama"])
stop_service(["service", "ollama", "stop"])

for attempt in range(15):
    found = targets()
    if not found:
        break
    for pid, stamp in found.items():
        if identity(pid) != stamp:
            continue
        try:
            sig = signal.SIGTERM if attempt == 0 else signal.SIGKILL
            print(f"[takeover] {sig.name} PID {pid}", flush=True)
            os.kill(pid, sig)
        except ProcessLookupError:
            pass
    time.sleep(2)

if targets():
    raise SystemExit("Conflicting services keep restarting")
for n in sorted(ports):
    if listeners(n):
        raise SystemExit(f"Port {n} remains occupied (protected or inaccessible process)")
    with socket.socket() as sock:
        sock.bind(("0.0.0.0", n))
remaining = gpu_pids()
if remaining:
    raise SystemExit(f"GPU still has compute processes {sorted(remaining)}; inaccessible/host PIDs are not killed")
print("[takeover] AI processes stopped; ports and GPU compute cleared. Persistent files retained.")
