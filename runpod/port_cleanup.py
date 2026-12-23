"""Reclaim the TCP port needed by the installer in this dedicated Pod."""
import errno
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path


class ProtectedListener(RuntimeError):
    """Keep the installer and Pod management connections alive."""

    def __init__(self, port, proc, bound):
        self.port = port
        name = (proc / "comm").read_text().strip()
        super().__init__(f"พอร์ต {port} สงวนไว้ให้ PID {proc.name} ({name}) พอร์ต {sorted(bound)}")


def sockets(state="0A"):
    ports = {}
    for name in ("tcp", "tcp6"):
        table = Path("/proc/net") / name
        if not table.exists():
            continue
        for line in table.read_text().splitlines()[1:]:
            fields = line.split()
            if fields[3] == state and fields[9] != "0":
                ports[f"socket:[{fields[9]}]"] = int(fields[1].split(":")[-1], 16)
    return ports


def listener_has_file(port, path):
    ports = sockets()
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit() or port not in owned(proc, ports):
            continue
        try:
            for fd in (proc / "fd").iterdir():
                try:
                    if fd.samefile(path):
                        return True
                except FileNotFoundError:
                    continue
        except (LookupError, PermissionError, FileNotFoundError, ProcessLookupError):
            continue
    return False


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


def ancestors():
    result = {1}
    pid = os.getpid()
    while pid > 1 and pid not in result:
        result.add(pid)
        try:
            pid = int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            break
    return result


def protected(proc, bound):
    if int(proc.name) in ancestors() or bound & {22, 8888}:
        return True
    args = (proc / "cmdline").read_bytes().lower().split(b"\0")
    return any(os.path.basename(arg).startswith((b"jupyter", b"sshd")) for arg in args)


def stop_supervised(pids):
    # Ask supervisord to stop just the matched service so it cannot respawn
    # between the proxy probe and the real API (e.g. template nginx).
    try:
        result = subprocess.run(["supervisorctl", "status"], capture_output=True, text=True, timeout=3)
        for line in result.stdout.splitlines():
            fields = line.split()
            if (len(fields) >= 4 and fields[1:3] == ["RUNNING", "pid"]
                    and fields[3].rstrip(",") in pids and fields[0] != "all"):
                subprocess.run(["supervisorctl", "stop", fields[0]], timeout=5,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        pass


def release(port, grace=2):
    # Pin PIDs and recheck ownership before signalling, even after a restart.
    ports = sockets()
    if port not in ports.values():
        return
    handles = {}
    try:
        for proc in Path("/proc").iterdir():
            if not proc.name.isdigit() or port not in owned(proc, ports):
                continue
            try:
                handles[proc] = os.pidfd_open(int(proc.name))
                bound = owned(proc, ports)
                if port not in bound:
                    os.close(handles.pop(proc))
                    continue
                if protected(proc, bound):
                    raise ProtectedListener(port, proc, bound)
            except (FileNotFoundError, ProcessLookupError):
                continue
        if not handles:
            return
        stop_supervised({proc.name for proc in handles})
        for sig, delay in ((signal.SIGTERM, grace), (signal.SIGKILL, 1)):
            ports = sockets()
            if port not in ports.values():
                return
            for proc, handle in handles.items():
                if port not in owned(proc, ports):
                    continue
                print(f"พอร์ต {port} ส่ง {sig.name} ให้ PID {proc.name}", file=sys.stderr, flush=True)
                try:
                    signal.pidfd_send_signal(handle, sig)
                except ProcessLookupError:
                    pass
            deadline = time.monotonic() + delay
            while time.monotonic() < deadline:
                ports = sockets()
                if not any(port in owned(proc, ports) for proc in handles):
                    return
                time.sleep(0.1)
    finally:
        for handle in handles.values():
            os.close(handle)


def acquire(port, bind):
    """Retry the actual bind. Network/proxy errors must never trigger a takeover."""
    if os.environ.get("AICC_SHARE") == "1":
        # Never evict another program if it won a race for a private port.
        return bind()
    for attempt in range(5):
        try:
            return bind()
        except OSError as exc:
            if exc.errno == errno.EACCES:
                raise PermissionError(errno.EACCES, f"ไม่มีสิทธิ์เปิดพอร์ต {port}") from exc
            if exc.errno != errno.EADDRINUSE:
                raise
        if attempt == 4:
            raise RuntimeError(f"พอร์ต {port} ยังถูกใช้งานหลังลองคืนพอร์ตแล้ว ตรวจเจ้าของพอร์ตหรือบริการที่เปิดกลับ")
        print(f"พอร์ต {port} ไม่ว่าง กำลังคืนพอร์ต ({attempt + 1}/4)", file=sys.stderr, flush=True)
        release(port)
        time.sleep(.15)


def ensure_free(port):
    def bind():
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("0.0.0.0", port))
            sock.listen()
    acquire(port, bind)


if __name__ == "__main__":
    try:
        ensure_free(int(sys.argv[1]))
    except (OSError, RuntimeError) as exc:
        sys.exit(str(exc))
