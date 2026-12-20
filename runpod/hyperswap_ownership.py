"""Local service ownership checks. Never use a listener or GPU PID alone."""
import os
from pathlib import Path


def swap_service(proc, args):
    """Only services from this workspace and Pod. A port or a GPU PID is not ownership."""
    root = Path("/workspace/runpod")
    pod = os.environ.get("RUNPOD_POD_ID")
    if not pod or ("RUNPOD_POD_ID=" + pod).encode() not in (proc / "environ").read_bytes().split(b"\0"):
        return False
    if (proc / "ns/pid").stat().st_ino != Path("/proc/self/ns/pid").stat().st_ino:
        return False
    def recorded(name):
        path = root / name / "server.pid"
        return path.is_file() and not path.is_symlink() and path.read_text().strip() == proc.name
    if os.path.basename(args[0]) == b"ollama":
        return args[1:2] == [b"serve"] and (recorded("story") or recorded("vision-friend"))
    if not os.path.basename(args[0]).startswith(b"python"):
        return False
    if args[1:4] == [b"-m", b"uvicorn", b"hyperswap_api:app"]:
        return recorded("hyperswap") and (proc / "cwd").resolve() == root / "hyperswap"
    if len(args) < 2:
        return False
    script = args[1]
    if script == b"/workspace/runpod/chat-gateway/pod_chat.py":
        return recorded("chat-gateway")
    if script == b"/workspace/runpod/source/runpod/supervise.py":
        return len(args) > 3 and args[2:3] == [b"/workspace/runpod/pids"] and args[3] in (b"bridge", b"comfyui", b"ollama-chat")
    return script in (b"/workspace/runpod/source/runpod/bridge/main.py", b"/workspace/ComfyUI/main.py")
