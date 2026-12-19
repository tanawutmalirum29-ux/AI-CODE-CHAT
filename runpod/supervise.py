"""One small supervisor per service. Stopping it also stops its child."""
import fcntl
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path


def main(pid_dir, name, *command):
    directory = Path(pid_dir)
    child_pid = directory / f"{name}.child.pid"
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    with (directory / f"{name}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        delay = 1
        while not stopping.is_set():
            started = time.monotonic()
            child = subprocess.Popen(command, start_new_session=True)
            try:
                child_pid.write_text(f"{child.pid}\n")
                while child.poll() is None and not stopping.wait(0.5):
                    pass
            finally:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=24)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait()
                child_pid.unlink(missing_ok=True)
            if not stopping.is_set():
                if time.monotonic() - started > 60:
                    delay = 1
                print(f"{name} exited ({child.returncode}), restarting in {delay}s", flush=True)
                stopping.wait(delay)
                delay = min(delay * 2, 60)


if __name__ == "__main__":
    main(*sys.argv[1:])
