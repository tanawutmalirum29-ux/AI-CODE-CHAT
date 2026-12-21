"""RunPod image runtime migration. The volume may outlive both the Pod and its PIDs."""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import tempfile

import port_cleanup

LOCAL_VENVS = (Path(os.environ["AICC_LOCAL_ROOT"]) / "legacy-venvs" if "AICC_LOCAL_ROOT" in os.environ
               else Path("/opt/runpod-image-venvs"))
TERMINAL = {"completed", "failed", "cancelled"}


def check_journal(state, bridge_port):
    """A live lock belongs to the worker, not to a stale job on a recycled volume."""
    images = state / "jobs/images"
    lock = images / "worker.lock"
    if not lock.exists():
        return
    if lock.is_symlink() or lock.resolve() != lock:
        raise RuntimeError("ตำแหน่งไฟล์ล็อกงานภาพไม่ปลอดภัย")
    with lock.open("r+b") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # No live worker. The next Bridge will recover its own journal.
            return
        except BlockingIOError:
            pass
        if not port_cleanup.listener_has_file(bridge_port, lock):
            raise RuntimeError("Volume ยังมี Bridge อื่นใช้งานอยู่ ไม่เปลี่ยนชุดติดตั้ง")
        db = images / "jobs.sqlite3"
        with contextlib.closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)) as conn:
            states = conn.execute("SELECT DISTINCT status FROM jobs")
            if any(status not in TERMINAL for status, in states):
                raise RuntimeError("ยังมีงานภาพในคิว Bridge ไม่หยุดงานที่กำลังทำ")
        for entry in (state / "jobs/videos").glob("*.json"):
            if entry.is_symlink() or json.loads(entry.read_text()).get("status") not in TERMINAL:
                raise RuntimeError("ยังมีงานวิดีโอในคิว Bridge ไม่หยุดงานที่กำลังทำ")


def check_idle(state, bridge_port, comfy_port, get):
    # Check BOTH queues before releasing even the first port. Never clear job files.
    check_journal(state, bridge_port)
    if comfy_port in port_cleanup.sockets().values():
        try:
            queue = get(f"http://127.0.0.1:{comfy_port}/queue")
            idle = queue.get("queue_running") == [] and queue.get("queue_pending") == []
        except (OSError, ValueError, AttributeError) as exc:
            raise RuntimeError(f"ตรวจคิว ComfyUI พอร์ต {comfy_port} ไม่ได้ จึงไม่หยุดบริการ") from exc
        if not idle:
            raise RuntimeError("ยังมีงาน GPU อยู่ จึงไม่หยุด Bridge หรือ ComfyUI")


def replacing(state, pod, managed):
    marker = state / "image-pod-id"
    if marker.is_symlink():
        raise RuntimeError("ไฟล์ Pod ID ต้องไม่เป็น symlink")
    if marker.exists():
        return marker.read_text().strip() != pod
    # Upgrade an older installation in place if it is running on this machine.
    return not managed


def archive(state, here):
    """Move only replaceable runtime files, on their original filesystems."""
    paths = [state / name for name in ("image-runtime.sha256", "resource-profile.json", "comfyui-commit.txt")]
    paths.append(here / ".env")
    for name in ("bridge", "comfyui"):
        paths += [state / "pids" / (name + suffix) for suffix in (".pid", ".child.pid")]
        paths.append(state.parent / "venvs" / name)
    for item in paths + [LOCAL_VENVS]:
        if item.resolve() != item or item.is_symlink():
            raise RuntimeError(f"ไม่ย้ายไฟล์ผ่าน symlink ที่ {item}")
    if LOCAL_VENVS.is_dir() and LOCAL_VENVS.stat().st_uid == os.geteuid():
        paths.extend(LOCAL_VENVS / name for name in ("bridge", "comfyui"))
    paths = [item for item in paths if item.exists()]
    if not paths:
        return
    saved = Path(tempfile.mkdtemp(prefix="previous-image-", dir=state))
    print(f"  ย้ายชุดรันเดิมไปที่ {saved} และแยก venv บน /opt ไว้ข้างชุดใหม่")
    moved = []
    try:
        for item in paths:
            dest = saved / item.name
            if item.parent == LOCAL_VENVS:
                dest = item.with_name(f"{item.name}.{saved.name}")
            if dest.exists() or dest.is_symlink():
                raise RuntimeError(f"พบไฟล์สำรองซ้ำที่ {dest}")
            item.rename(dest)
            moved.append((item, dest))
    except BaseException:
        for source, dest in reversed(moved):
            dest.rename(source)
        raise


def stop_local(state):
    """Release managed chat/swap processes before switching profiles on Linux."""
    import select
    import signal

    for name in ("chat-gateway", "hyperswap", "story", "vision-friend"):
        folder = state / name
        marker = folder / "server.pid"
        if marker.resolve() != marker or not marker.is_file():
            continue
        text = marker.read_text().strip()
        if not text.isdigit() or not 1 < int(text) < 2**31:
            continue
        # Hold a kernel reference before inspecting process identity to avoid
        # signalling an unrelated process after PID reuse.
        try:
            with contextlib.closing(os.fdopen(os.pidfd_open(int(text)), "rb", buffering=0)) as handle:
                # Container PID 1 may leave exited children in /proc indefinitely.
                # Their environ can give EACCES even to the original owner.
                if select.select([handle], [], [], 0)[0]:
                    continue
                proc = Path("/proc") / text
                try:
                    argv = (proc / "cmdline").read_bytes().split(b"\0")
                    env = (proc / "environ").read_bytes().split(b"\0")
                except PermissionError:
                    if select.select([handle], [], [], 0)[0]:
                        continue
                    raise
                if b"AICC_LOCAL_ROOT=" + bytes(state.parent) not in env:
                    continue
                if name == "chat-gateway":
                    match = argv[1:2] == [bytes(folder / "pod_chat.py")]
                elif name == "hyperswap":
                    match = argv[1:4] == [b"-m", b"uvicorn", b"hyperswap_api:app"]
                else:
                    match = (os.path.basename(argv[0]) == b"ollama" and argv[1:2] == [b"serve"]
                             and b"OLLAMA_MODELS=" + bytes(folder / "models") in env)
                if not match:
                    continue
                signal.pidfd_send_signal(handle.fileno(), signal.SIGTERM)
                if not select.select([handle], [], [], 30)[0]:
                    raise RuntimeError(f"ยังปิด {name} ไม่สำเร็จ จึงยังไม่เริ่มชุดใหม่")
        except (FileNotFoundError, ProcessLookupError):
            continue


if __name__ == "__main__":
    import sys
    if sys.argv[1:] == ["--stop-local"]:
        stop_local(Path(os.environ["AICC_LOCAL_ROOT"]) / "runpod")
