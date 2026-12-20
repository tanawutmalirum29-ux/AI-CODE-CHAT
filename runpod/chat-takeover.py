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
dedicated_swap = "--hyperswap" in sys.argv[2:]
ports = {port, 8000, 8001}
if "--combo" in sys.argv[2:]:
    ports.add(8188)
if dedicated_swap:
    ports = {port}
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

if dedicated_swap:
    from hyperswap_ownership import swap_service

def targets():
    found = set()
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        try:
            args = (proc / "cmdline").read_bytes().split(b"\0")
            if dedicated_swap:
                if swap_service(proc, args):
                    found.add(int(proc.name))
                continue
            exe = os.path.basename(args[0])
            if args[1:2] == [b"/workspace/runpod/chat-gateway/pod_chat.py"] and exe.startswith(b"python"):
                found.add(int(proc.name))
            if (exe == b"ollama" and any(a in (b"serve", b"runner") for a in args[1:])) or any(
                a.endswith((b"/ComfyUI/main.py", b"/runpod/bridge/main.py")) for a in args
            ):
                found.add(int(proc.name))
        except OSError:
            pass
    for n in ([] if dedicated_swap else ports):
        found.update(int(x) for x in re.findall(r"pid=(\d+)", listeners(n)))
    for pid in ([] if dedicated_swap else gpu_pids()):
        if local_gpu_process(pid):
            found.add(pid)
    return {pid: stamp for pid in found - protected if (stamp := identity(pid)) is not None}

def stop_service(command):
    try:
        subprocess.run(command, timeout=10, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass

if dedicated_swap:
    occupied = listeners(port)
    owners = {int(p) for p in re.findall(r"pid=(\d+)", occupied)}
    if occupied and (not owners or not owners.issubset(targets())):
        raise SystemExit("Port 8001 is owned by an unrelated service; nothing stopped")
elif any("nginx" in listeners(n) for n in ports):
    stop_service(["supervisorctl", "stop", "nginx"])
    stop_service(["service", "nginx", "stop"])
if not dedicated_swap:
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
            sig = signal.SIGTERM if attempt < (12 if dedicated_swap else 1) else signal.SIGKILL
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
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("0.0.0.0", n))
remaining = gpu_pids()
if remaining:
    raise SystemExit(f"GPU still has compute processes {sorted(remaining)}; inaccessible/host PIDs are not killed")
if "--combo" in sys.argv[2:]:
    import fcntl
    import json
    import sqlite3
    import tempfile
    from contextlib import closing
    jobs = Path("/workspace/runpod/jobs")
    if jobs.resolve() != jobs:
        raise SystemExit("Unexpected jobs path")
    image_dir = jobs / "images"
    if image_dir.resolve() != image_dir:
        raise SystemExit("Unexpected image journal path")
    terminal = {"completed", "failed", "cancelled"}
    now = time.time()
    if image_dir.exists():
        lock = image_dir / "worker.lock"
        if lock.is_symlink():
            raise SystemExit("Unsafe worker lock")
        with lock.open("a+b") as guard:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
            db = image_dir / "jobs.sqlite3"
            if db.is_symlink():
                raise SystemExit("Unsafe image journal")
            if db.exists():
                with closing(sqlite3.connect(db, timeout=5)) as conn, conn:
                    for job_id, raw in conn.execute("SELECT id,record FROM jobs WHERE status NOT IN ('completed','failed','cancelled')").fetchall():
                        record = json.loads(raw)
                        record.update(status="cancelled", stage="cancelled", cancel_requested=True,
                                      completed_at=now, updated_at=now, progress=None, error=None,
                                      reserved_bytes=0)
                        conn.execute("UPDATE jobs SET record=?, updated=?, status=? WHERE id=?",
                                     (json.dumps(record, ensure_ascii=False), now, "cancelled", job_id))
    video_dir = jobs / "videos"
    if video_dir.resolve() != video_dir:
        raise SystemExit("Unexpected video journal path")
    for entry in video_dir.glob("*.json"):
        if entry.is_symlink() or not entry.is_file():
            continue
        record = json.loads(entry.read_text())
        if record.get("id") != entry.stem or record.get("status") in terminal:
            continue
        record.update(status="cancelled", stage="cancelled", cancel_requested=True,
                      completed_at=now, updated_at=now, progress=None, cleanup_pending=False,
                      error="Cancelled by combined installer", error_code="cancelled")
        with tempfile.NamedTemporaryFile(mode="w", dir=video_dir, delete=False) as temp:
            json.dump(record, temp, ensure_ascii=False)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, entry)
    print("[takeover] Old queued image/video jobs marked cancelled; completed results retained.")
print("[takeover] AI processes stopped; ports and GPU compute cleared. Persistent files retained.")
