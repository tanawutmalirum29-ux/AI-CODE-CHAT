"""One-use local PNG pairing. Only the authenticated site backend needs a Pod key."""
import hashlib
import hmac
import json
import os
import re
import secrets
import shlex
import sys
import tempfile
import time
from contextlib import contextmanager, suppress
from pathlib import Path

TTL = 600
ROOT = Path(os.environ.get("AICC_LOCAL_ROOT", "/opt/aicc"))
WORKSPACE = Path("/workspace")


def installation():
    path = os.environ.get("AICC_STATUS")
    if not path:
        return {}
    try:
        state = json.loads(Path(path).read_text())
        # The Pod ID is internal. Never advertise status from a copied runtime.
        if state.pop("podId", None) != os.environ.get("RUNPOD_POD_ID"):
            return {"installation": {"phase": "failed", "connected": False, "writable": False,
                                     "storageError": "disconnected"}}
        if state["phase"] not in {"ready", "failed", "unverified"}:
            state["seconds"] = max(0, int(time.time() - float(os.environ["AICC_STARTED"])))
        # Check the kernel mount ID locally. Never issue paid storage reads on health polls.
        if state.get("connected"):
            live = False
            with suppress(OSError):
                for line in Path("/proc/self/mountinfo").read_text().splitlines():
                    fields = line.split()
                    if fields[0] == str(state.get("mountId")):
                        path = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
                        live = path == state.get("mountPath") and "ro" not in (fields[5]+","+fields[-1]).split(",")
                        break
            if not live:
                state.update(phase="failed", connected=False, writable=False, storageError="disconnected")
        return {"installation": state}
    except (OSError, ValueError, KeyError):
        return {}



def _write(path, data):
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, prefix=".qr-", delete=False)
    try:
        with tmp:
            tmp.write(data)
        os.replace(tmp.name, path)
    except BaseException:
        with suppress(OSError):
            os.unlink(tmp.name)
        raise


class Pairing:
    def __init__(self, pod, port, role, *, root=ROOT):
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{4,55}", pod) or not 1 <= port <= 65535:
            raise ValueError("Invalid RunPod address")
        if role not in ("studio", "combo", "chat", "swap", "hyperswap"):
            raise ValueError("Unknown service")
        self.pod, self.port, self.role = pod, port, role
        self.folder = root / "runpod"
        self.folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.folder.resolve() != self.folder:
            raise ValueError("Unexpected service directory")
        self.png = root / f"RunPod-{port}.png"
        self.workspace_png = WORKSPACE / self.png.name
        self.state = self.folder / f".pair-{port}.json"
        self.renew = self.folder / f"new-qr-{port}.sh"

    @contextmanager
    def locked(self):
        import fcntl
        fd = os.open(self.state.with_suffix(".lock"), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "r+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def publish_png(self, image):
        # JupyterLab opens /workspace. Only the one-time PNG belongs there.
        if self.workspace_png == self.png or os.environ.get("AICC_WORKSPACE_QR") == "0":
            return self.png
        try:
            WORKSPACE.mkdir(mode=0o700, exist_ok=True)
            if WORKSPACE.is_symlink() or self.workspace_png.is_symlink():
                raise OSError("Unexpected QR symlink")
            _write(self.workspace_png, image)
            return self.workspace_png
        except OSError:
            print(f"บันทึก QR ใน {WORKSPACE} ไม่ได้ ใช้ไฟล์ใน Pod หรือสแกนจาก Terminal", file=sys.stderr)
            return self.png

    def remove_workspace_png(self):
        # Another Pod may have replaced the same filename on a shared volume.
        if self.workspace_png == self.png or os.environ.get("AICC_WORKSPACE_QR") == "0":
            return
        with suppress(OSError):
            path = self.workspace_png
            if WORKSPACE.is_symlink() or path.is_symlink() or not path.is_file():
                return
            original = self.png.read_bytes()
            with path.open("rb") as copy:
                if copy.read(len(original) + 1) == original:
                    path.unlink()

    def issue(self, *, terminal=False):
        from io import BytesIO

        import segno
        token = secrets.token_urlsafe(32)
        payload = f"AICC1:{self.pod}:{self.port}:{token}"
        image = BytesIO()
        qr = segno.make_qr(payload, error="m")
        qr.save(image, kind="png", scale=10, border=4)
        state = {"pod": self.pod, "role": self.role, "expires": int(time.time()) + TTL,
                     "digest": hashlib.sha256(token.encode()).hexdigest()}
        with self.locked():
            _write(self.state, json.dumps(state).encode())
            _write(self.png, image.getvalue())
            env = ["env", "AICC_LOCAL_ROOT=" + str(self.folder.parent)]
            if os.environ.get("AICC_WORKSPACE_QR") == "0":
                env.append("AICC_WORKSPACE_QR=0")
            command = shlex.join([*env, sys.executable, str(Path(__file__).resolve()), str(self.port), self.role])
            _write(self.renew, ("#!/bin/sh\nexec " + command + "\n").encode())
            visible = self.publish_png(image.getvalue())
        if sys.stdout.isatty() and (terminal or __name__ == "__main__"):
            qr.terminal(compact=True)
        print(f"QR PNG  {visible} (10 min, single use)\nRenew   bash {self.renew}", flush=True)

    def claim(self, token):
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            return False
        with self.locked():
            try:
                data = json.loads(self.state.read_text())
            except (OSError, ValueError):
                return False
            if data.get("pod") != self.pod or data.get("role") != self.role:
                return False
            valid = time.time() < data["expires"]
            if valid and not hmac.compare_digest(data["digest"], hashlib.sha256(token.encode()).hexdigest()):
                return False
            self._clear()
            return valid

    def revoke(self):
        with self.locked():
            self._clear()
            self.renew.unlink(missing_ok=True)

    def _clear(self):
        self.state.unlink(missing_ok=True)
        self.remove_workspace_png()
        self.png.unlink(missing_ok=True)


def revoke_all(root):
    """Called by stop.sh all, even before the service venv has been installed."""
    folder = root / "runpod"
    for state in folder.glob(".pair-*.json"):
        match = re.fullmatch(r"\.pair-([0-9]{1,5})\.json", state.name)
        if not match or state.is_symlink() or not state.is_file():
            continue
        try:
            data = json.loads(state.read_text())
            pair = Pairing(data["pod"], int(match[1]), data["role"], root=root)
        except (FileNotFoundError, ValueError, KeyError, TypeError):
            continue
        pair.revoke()


def register_pairing(app, port, role, key, *, root=ROOT):
    pod = os.environ.get("RUNPOD_POD_ID")
    if not pod or os.environ.get("AICC_SHARE") == "1":
        return
    pair = Pairing(pod, port, role, root=root)
    if not os.environ.get("AICC_STATUS"):
        pair.issue()

    register_redemption(app, pair, key)


def register_redemption(app, pair, key):
    from fastapi import HTTPException, Request
    from fastapi.responses import JSONResponse

    @app.post("/v1/pair", include_in_schema=False)
    def redeem(request: Request):
        header = request.headers.get("authorization", "")
        if not header.startswith("Pair ") or not pair.claim(header[5:]):
            raise HTTPException(401, "Pairing code invalid or expired")
        return JSONResponse({"pod": pair.pod, "port": pair.port, "role": pair.role, "key": key},
                            headers={"Cache-Control": "private, no-store"})


if __name__ == "__main__":
    Pairing(os.environ["RUNPOD_POD_ID"], int(sys.argv[1]), sys.argv[2]).issue()
