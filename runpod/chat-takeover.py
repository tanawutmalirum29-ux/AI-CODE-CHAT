#!/usr/bin/env python3
"""Exclusive AI installation for a dedicated RunPod; never delete persistent files."""
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

from port_cleanup import ancestors

root = Path(os.environ.get("AICC_LOCAL_ROOT", "/opt/aicc"))


def identity(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return fields[19] if fields[0] != "Z" else None
    except (OSError, IndexError):
        return None


def gpu_pids():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-compute-apps=pid", "--format=csv,noheader,nounits"],
            text=True, timeout=8,
        )
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        print("อ่าน PID จาก nvidia-smi ไม่ได้ จะหยุดบริการ AI ที่พบใน Pod", file=sys.stderr)
        return set()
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
    protected = ancestors()
    shared = os.environ.get("AICC_SHARE") == "1"
    found = set()
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        try:
            args = (proc / "cmdline").read_bytes().split(b"\0")
            exe = os.path.basename(args[0])
            if shared:
                # The managed gateway, HyperSwap and Ollama all start in a project directory.
                # Do not touch an unrelated GPU workload or an Ollama system service.
                cwd = (proc / "cwd").resolve(strict=True)
                if not cwd.is_relative_to(root):
                    continue
            if args[1:2] == [bytes(root / "runpod/chat-gateway/pod_chat.py")] and exe.startswith(b"python"):
                found.add(int(proc.name))
            if (args[1:4] == [b"-m", b"uvicorn", b"hyperswap_api:app"] or
                    (len(args) > 2 and args[1].endswith(b"/runpod/prepare.py") and args[2] == b"--monitor")):
                found.add(int(proc.name))
            if (exe == b"ollama" and any(a in (b"serve", b"runner") for a in args[1:])) or any(
                a.endswith((b"/ComfyUI/main.py", b"/runpod/bridge/main.py")) for a in args
            ):
                found.add(int(proc.name))
        except OSError:
            pass
    for pid in ([] if shared else gpu_pids()):
        if local_gpu_process(pid):
            found.add(pid)
    return {pid: stamp for pid in found - protected if (stamp := identity(pid)) is not None}


def stop_service(command):
    try:
        subprocess.run(command, timeout=10, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass


def stop_workloads():
    if os.environ.get("AICC_SHARE") != "1":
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
    else:
        if targets():
            raise SystemExit("Conflicting services keep restarting")
    remaining = gpu_pids()
    if remaining:
        print(f"GPU ยังรายงาน PID ที่ยืนยันไม่ได้ว่าอยู่ใน Pod นี้ {sorted(remaining)}", file=sys.stderr)


def cancel_unfinished_jobs():
    import fcntl
    import json
    import sqlite3
    import tempfile
    from contextlib import closing
    jobs = root / "runpod/jobs"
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
                                      cleanup_pending=False, reserved_bytes=0)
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
                      error="Cancelled by new AI installation", error_code="cancelled")
        with tempfile.NamedTemporaryFile(mode="w", dir=video_dir, delete=False) as temp:
            json.dump(record, temp, ensure_ascii=False)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, entry)
    if image_dir.exists() or video_dir.exists():
        print("ยกเลิกงานภาพและวิดีโอที่ยังไม่เสร็จแล้ว เก็บผลงานที่เสร็จไว้")


if __name__ == "__main__":
    stop_workloads()
    cancel_unfinished_jobs()
