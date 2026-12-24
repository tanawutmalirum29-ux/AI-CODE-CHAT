"""Reclaim the TCP port needed by the installer in this dedicated Pod."""
import errno
import os
import signal
import socket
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


def release(port, reclaim=False, force=False):
    # Explicit opt-in applies only to the selected public port. Never signal
    # a process merely because the external HTTP proxy returned an error.
    ports = sockets()
    owners = []
    for proc in Path("/proc").glob("[0-9]*"):
        bound = owned(proc, ports)
        if port not in bound:
            continue
        try:
            if not reclaim or port in (22, 8888) or protected(proc, bound):
                raise ProtectedListener(port, proc, bound)
            if not (proc / "ns/pid").samefile("/proc/self/ns/pid"):
                raise ProtectedListener(port, proc, bound)
            owners.append(proc)
        except (FileNotFoundError, ProcessLookupError):
            continue
    # Inspect all holders before signaling any; common nginx listeners can
    # be shared by its master and workers.
    for proc in owners:
        try:
            fd = os.pidfd_open(int(proc.name))
            try:
                bound = owned(proc, sockets())
                if port not in bound:
                    continue
                if protected(proc, bound) or not (proc / "ns/pid").samefile("/proc/self/ns/pid"):
                    raise ProtectedListener(port, proc, bound)
                sig = signal.SIGKILL if force else signal.SIGTERM
                print(f"คืนพอร์ต {port}: {sig.name} PID {proc.name} พอร์ต {sorted(bound)}",
                      file=sys.stderr, flush=True)
                signal.pidfd_send_signal(fd, sig)
            finally:
                os.close(fd)
        except (FileNotFoundError, ProcessLookupError):
            continue

def acquire(port, bind, reclaim=False):
    """Wait for the OS to release a previously managed port.
    Only a local EADDRINUSE warrants takeover. Never signal on a proxy error.
    """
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
        if reclaim:
            release(port, reclaim=True, force=attempt >= 1)
            time.sleep(.8)
        else:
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
