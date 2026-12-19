"""Opt-in Linux cleanup of conflicting TCP listeners in this Pod."""
import os
import signal
import time
from pathlib import Path


def sockets():
    ports = {}
    for name in ("tcp", "tcp6"):
        table = Path("/proc/net") / name
        if not table.exists():
            continue
        for line in table.read_text().splitlines()[1:]:
            fields = line.split()
            if fields[3] == "0A":  # TCP_LISTEN only
                ports[f"socket:[{fields[9]}]"] = int(fields[1].split(":")[-1], 16)
    return ports


def owned(proc, ports):
    found = set()
    try:
        for fd in (proc / "fd").iterdir():
            try:
                link = os.readlink(fd)
            except FileNotFoundError:
                continue
            if link in ports:
                found.add(ports[link])
    except (PermissionError, FileNotFoundError, ProcessLookupError):
        return set()
    return found


def protected(proc, bound):
    if int(proc.name) in (1, os.getpid(), os.getppid()) or bound & {22, 8888}:
        return True
    args = (proc / "cmdline").read_bytes().lower().split(b"\0")
    return any(b"jupyter" in arg or b"sshd" in arg for arg in args)


def release(port, grace=4):
    # Pin each PID before inspecting its sockets. Never signal a reused PID.
    ports = sockets()
    handles = {}
    try:
        for proc in Path("/proc").iterdir():
            if not proc.name.isdigit():
                continue
            try:
                handle = os.pidfd_open(int(proc.name))
            except (ProcessLookupError, PermissionError):
                continue
            handles[proc] = handle
            bound = owned(proc, ports)
            if port not in bound:
                os.close(handles.pop(proc))
                continue
            if protected(proc, bound):
                raise RuntimeError(f"พอร์ต {port} เป็นของบริการระบบหรือ Terminal (PID {proc.name}) จึงไม่ปิด")
        if not handles:
            raise RuntimeError(f"ระบุเจ้าของพอร์ต {port} ใน Pod ไม่ได้ จึงไม่ส่งสัญญาณ")
        for sig, delay in ((signal.SIGTERM, grace), (signal.SIGKILL, 2)):
            ports = sockets()
            for proc, handle in handles.items():
                bound = owned(proc, ports)
                if port not in bound or protected(proc, bound):
                    continue
                print(f"พอร์ต {port} ส่ง {sig.name} ให้ PID {proc.name}")
                try:
                    signal.pidfd_send_signal(handle, sig)
                except ProcessLookupError:
                    pass
            deadline = time.monotonic() + delay
            while time.monotonic() < deadline:
                if port not in sockets().values():
                    return
                time.sleep(0.15)
        raise RuntimeError(f"พอร์ต {port} ยังถูกใช้งาน อาจมีบริการเปิดกลับอัตโนมัติ")
    finally:
        for handle in handles.values():
            os.close(handle)
