#!/usr/bin/env python3
"""Portable, loopback-only local GPU worker lifecycle (Windows/Linux/WSL2).

The checkout contains code only. Models, private config, jobs and process identity
records live in a caller-selected data directory and survive Bridge updates.
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import contextmanager
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
BRIDGE = REPO / "runpod" / "bridge"
sys.path.insert(0, str(BRIDGE))
from resource_manager import MODES, probe_torch, write_launch_plan  # noqa: E402

DEFAULT_STORAGE = Path.home() / ".ai-code-chat-worker"
COMFY_REPOSITORY = "https://github.com/Comfy-Org/ComfyUI.git"


def python_in(venv: Path) -> Path:
    return venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def private_write(path: Path, value: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise RuntimeError("Refusing a symlink for private config")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, prefix=".worker-", delete=False) as file:
        temp = Path(file.name)
        try:
            file.write(value)
            file.flush()
            os.fsync(file.fileno())
        except BaseException:
            temp.unlink(missing_ok=True)
            raise
    try:
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)
    path.chmod(0o600)


def run(argv, **kwargs):
    subprocess.run([str(arg) for arg in argv], check=True, **kwargs)


def clean_env():
    # Keep OS/CUDA paths, drop all inherited provider/credential values.
    sensitive = ("KEY", "SECRET", "TOKEN", "PASSWORD", "CREDENTIAL", "AUTHORIZATION")
    return {k: v for k, v in os.environ.items() if not any(tag in k.upper() for tag in sensitive)}


def load_config(storage: Path) -> dict:
    path = storage / "worker.json"
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 64 * 1024:
        raise RuntimeError("Run setup first: private worker.json is missing or invalid")
    config = json.loads(path.read_text(encoding="utf-8"))
    for key in ("comfy_path", "comfy_python", "bridge_python", "models_dir", "models_config"):
        if not isinstance(config.get(key), str) or not Path(config[key]).is_absolute():
            raise RuntimeError("Invalid worker path configuration")
    for key in ("bridge_port", "comfy_port"):
        if not isinstance(config.get(key), int) or not 1024 <= config[key] <= 65535:
            raise RuntimeError("Worker ports must be 1024..65535")
    if config["bridge_port"] == config["comfy_port"]:
        raise RuntimeError("Bridge and ComfyUI require different ports")
    if config.get("memory_mode", "auto") not in MODES:
        raise RuntimeError("Invalid memory mode")
    return config


def setup(args):
    if sys.version_info[:2] != (3, 11):
        raise RuntimeError("Use Python 3.11 for setup (Bridge moderation dependencies are pinned for that runtime)")
    storage = args.storage.resolve()
    storage.mkdir(parents=True, exist_ok=True)
    try:
        storage.chmod(0o700)
    except OSError:
        pass
    if os.name == "nt":
        # chmod is not a Windows ACL. Restrict storage before writing any credential.
        import getpass
        run(["icacls", storage, "/inheritance:r", "/grant:r", f"{getpass.getuser()}:(OI)(CI)F"], capture_output=True)
    if (storage / "worker.json").exists():
        print("Existing worker preserved. Use update for Bridge updates; edit worker.json while stopped for configuration changes.")
        return
    comfy = Path(args.comfy_path).expanduser().resolve() if args.comfy_path else storage / "ComfyUI"
    models = Path(args.models).expanduser().resolve() if args.models else storage / "models"
    models.mkdir(parents=True, exist_ok=True)
    if not (comfy / "main.py").is_file():
        if comfy.exists() and any(comfy.iterdir()):
            raise RuntimeError("Existing ComfyUI path is not an intact checkout; no files were overwritten")
        run(["git", "clone", "--depth", "1", "--branch", args.comfy_ref, COMFY_REPOSITORY, comfy])
    if args.comfy_python:
        comfy_python = Path(args.comfy_python).expanduser().resolve()
        if not comfy_python.is_file():
            raise RuntimeError("ComfyUI Python interpreter not found")
    else:
        comfy_venv = storage / "venvs" / "comfyui"
        if not python_in(comfy_venv).exists():
            run([sys.executable, "-m", "venv", "--system-site-packages", comfy_venv])
        comfy_python = python_in(comfy_venv)
    if args.torch_index_url:
        # Explicit CUDA wheel choice is required; never silently replace a working torch install.
        if args.torch_index_url not in {"https://download.pytorch.org/whl/cu126", "https://download.pytorch.org/whl/cu128",
                                        "https://download.pytorch.org/whl/cu130"}:
            raise RuntimeError("Use an official CUDA wheel index from pytorch.org")
        run([comfy_python, "-m", "pip", "install", "torch", "torchvision", "torchaudio", "--index-url", args.torch_index_url])
    if not probe_torch(str(comfy_python), args.gpu_index).get("cudaAvailable"):
        raise RuntimeError("CUDA torch is not ready. Use an existing --comfy-python or explicitly select an official --torch-index-url for your driver; rerun setup. Models have not been changed.")
    run([comfy_python, "-m", "pip", "install", "-r", comfy / "requirements.txt"])
    bridge_venv = storage / "venvs" / "bridge"
    if not python_in(bridge_venv).exists():
        run([sys.executable, "-m", "venv", bridge_venv])
    bridge_python = python_in(bridge_venv)
    run([bridge_python, "-m", "pip", "install", "-r", BRIDGE / "requirements.txt", "psutil>=5.9,<8"])
    model_config = storage / "models.json"
    if not model_config.exists():
        template = json.loads((BRIDGE / "config" / "models.qwen-rapid-aio-nsfw-v23.json").read_text(encoding="utf-8"))
        if args.checkpoint:
            from models_config import check_checkpoint_name
            template["models"][0]["checkpoint"] = check_checkpoint_name(args.checkpoint)
        private_write(model_config, json.dumps(template, ensure_ascii=False, indent=2))
    key_path = storage / "bridge-api-key.txt"
    if not key_path.exists():
        private_write(key_path, secrets.token_urlsafe(48) + "\n")
    config = {"comfy_path": str(comfy), "comfy_python": str(comfy_python), "bridge_python": str(bridge_python),
              "models_dir": str(models), "models_config": str(model_config), "gpu_index": args.gpu_index,
              "memory_mode": "auto", "cpu_vae": False, "bridge_port": args.bridge_port, "comfy_port": args.comfy_port,
              "bridge_env": {"IMAGE_JOB_MAX_SECONDS": "14400", "IMAGE_JOB_NO_PROGRESS_TIMEOUT": "1800", "GPU_HOURLY_RATE": "0"}}
    private_write(storage / "worker.json", json.dumps(config, ensure_ascii=False, indent=2))
    # JSON is valid YAML: no hand-escaped Windows paths and no symlink/admin requirement.
    paths = {"ai_code_chat": {"base_path": str(models), "is_default": True,
                              "checkpoints": "checkpoints", "diffusion_models": "diffusion_models",
                              "text_encoders": "text_encoders", "vae": "vae", "loras": "loras"}}
    private_write(storage / "extra-model-paths.yaml", json.dumps(paths, indent=2))
    print(f"Worker installed. Private settings/key: {storage}")
    print("No model was downloaded. Put/reuse your existing checkpoint at models/checkpoints and run doctor, then start.")


def plan(storage: Path, config: dict):
    return write_launch_plan(argparse.Namespace(storage=str(storage), comfy_path=config["comfy_path"],
                             python=config["comfy_python"], models_config=config["models_config"], model_dir=config["models_dir"],
                             gpu_index=config.get("gpu_index", "0"), mode=config.get("memory_mode", "auto"),
                             cpu_vae=bool(config.get("cpu_vae")), output=str(storage / "runpod" / "preflight-profile.json")))


def doctor(storage: Path, config: dict):
    report = plan(storage, config)
    if "--extra-model-paths-config" not in report["supportedFlags"]:
        raise RuntimeError("ComfyUI is missing --extra-model-paths-config; update ComfyUI before using external models")
    from models_config import load_models
    from resource_manager import model_resource_info
    default, models = load_models(Path(config["models_config"]))
    info = model_resource_info(models[default], [Path(config["models_dir"]) / "checkpoints", Path(config["comfy_path"]) / "models" / "checkpoints"])
    if not info["found"]:
        raise RuntimeError("Main checkpoint missing. Set --models to your EXISTING models folder (containing checkpoints/), or edit models.json; no download is automatic.")
    # No raw environment/key and no untrusted model headers are printed.
    print(json.dumps({"ready": True, "profile": report["profile"], "mode": report["mode"],
                      "torch": report["torch"], "model": info, "warnings": report["warnings"]}, ensure_ascii=False, indent=2))
    return report


def _psutil():
    try:
        import psutil
        return psutil
    except ImportError:
        raise RuntimeError("Run this command with the worker Bridge Python (setup installs psutil there)")


def identity_process(record: dict):
    psutil = _psutil()
    try:
        process = psutil.Process(int(record["pid"]))
        if abs(process.create_time() - float(record["created"])) > 0.01:
            return None
        script = str(Path(record["script"]).resolve())
        if not any(str(Path(arg).resolve()) == script for arg in process.cmdline()[1:] if arg and not arg.startswith("-")):
            return None
        if process.status() == psutil.STATUS_ZOMBIE:
            return None
        return process
    except (psutil.Error, OSError, ValueError, KeyError, TypeError):
        return None


def state_file(storage):
    return storage / "processes.json"


def read_state(storage):
    try:
        path = state_file(storage)
        if path.is_symlink() or path.stat().st_size > 65536:
            return {}
        value = json.loads(path.read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


@contextmanager
def lifecycle_lock(storage):
    """Serialize start/stop/update so concurrent consoles cannot orphan a worker."""
    storage.mkdir(parents=True, exist_ok=True)
    path = storage / ".lifecycle.lock"
    if path.is_symlink():
        raise RuntimeError("Unsafe worker lock path")
    with path.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            if path.stat().st_size == 0:
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            if os.name == "nt":
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)


def save_state(storage, value):
    private_write(state_file(storage), json.dumps(value, indent=2))


def _port_free(port):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", port))


def _wait_health(url, record, timeout=180):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if identity_process(record) is None:
            raise RuntimeError("Worker exited before readiness; inspect its local log")
        try:
            with urllib.request.urlopen(url, timeout=3) as response:
                body = json.load(response)
                if "comfyui" in body and not body["comfyui"]:
                    raise OSError("ComfyUI is not ready")
                return
        except (OSError, ValueError):
            time.sleep(1)
    raise RuntimeError("Worker startup timed out; inspect its local log")


def _spawn(storage, name, python, script, args, env):
    log_dir = storage / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    kwargs = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
    with (log_dir / f"{name}.log").open("ab") as log:
        child = subprocess.Popen([str(python), str(script), *args], cwd=str(Path(script).parent), env=env,
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=log, **kwargs)
    process = _psutil().Process(child.pid)
    record = {"pid": child.pid, "created": process.create_time(), "script": str(Path(script).resolve())}
    if os.name == "nt":
        # This marker is recorded only after creating an isolated Windows group.
        record["windows_process_group"] = child.pid
    return record


def _stop_record(record):
    process = identity_process(record)
    if process is None:
        return
    try:
        group_id = record.get("windows_process_group")
        if os.name == "nt" and type(group_id) is int and group_id > 0 and group_id == process.pid:
            try:
                process.send_signal(signal.CTRL_BREAK_EVENT)
            except (OSError, ValueError):
                process.terminate()
        else:
            # Legacy/unmarked records cannot prove CREATE_NEW_PROCESS_GROUP.
            # Sending a console event to them can interrupt the caller's shell.
            # Windows terminate() targets this verified PID via TerminateProcess.
            process.terminate()
        process.wait(timeout=30)
    except _psutil().TimeoutExpired:
        process = identity_process(record)
        if process is not None:
            process.kill()
            process.wait(timeout=10)
    except _psutil().NoSuchProcess:
        pass


def start(storage, config):
    state = read_state(storage)
    existing = {name: record for name, record in state.items() if identity_process(record)}
    if "comfyui" in existing and "bridge" in existing:
        print("Worker already running; existing profile retained")
        return
    if "comfyui" in existing:
        # Bridge-only update must not misreport a new startup profile on the live ComfyUI.
        report = {"cliFlags": []}
    else:
        report = doctor(storage, config)
    started = []
    try:
        if "comfyui" not in existing:
            _port_free(config["comfy_port"])
            env = {**clean_env(), "CUDA_VISIBLE_DEVICES": str(config.get("gpu_index", "0"))}
            args = ["--listen", "127.0.0.1", "--port", str(config["comfy_port"]),
                    "--output-directory", str(storage / "comfy-output"),
                    "--extra-model-paths-config", str(storage / "extra-model-paths.yaml"), *report["cliFlags"]]
            if "--temp-directory" in report["supportedFlags"]:
                args.extend(["--temp-directory", str(storage / "comfy-temp")])
            private_write(storage / "runpod" / "resource-profile.json", json.dumps(report, indent=2))
            existing["comfyui"] = _spawn(storage, "comfyui", config["comfy_python"], Path(config["comfy_path"]) / "main.py", args, env)
            started.append("comfyui")
            save_state(storage, existing)
            _wait_health(f"http://127.0.0.1:{config['comfy_port']}/system_stats", existing["comfyui"])
        if "bridge" not in existing:
            _port_free(config["bridge_port"])
            key = os.environ.get("IMAGE_API_KEY") or (storage / "bridge-api-key.txt").read_text().strip()
            if len(key) < 32:
                raise RuntimeError("Bridge API key must have at least 32 characters")
            extra = config.get("bridge_env") or {}
            allowed = {k: str(v) for k, v in extra.items() if k.startswith("IMAGE_JOB_") or k in {"GPU_HOURLY_RATE", "PUBLIC_NSFW_THRESHOLD"}}
            # The record directory cannot be relocated via unvalidated bridge_env.
            env = {**clean_env(), **allowed, "HOST": "127.0.0.1", "PORT": str(config["bridge_port"]),
                   "IMAGE_API_KEY": key, "IMAGE_MODELS_CONFIG": config["models_config"],
                   "COMFYUI_URL": f"http://127.0.0.1:{config['comfy_port']}", "COMFYUI_PATH": config["comfy_path"],
                   "COMFYUI_OUTPUT_DIR": str(storage / "comfy-output"),
                   "COMFYUI_TEMP_DIR": str(storage / "comfy-temp") if (storage / "comfy-temp").exists() else str(Path(config["comfy_path"]) / "temp"),
                   "STORAGE_PATH": str(storage), "MODEL_DIR": config["models_dir"],
                   "GPU_RUNTIME_PROFILE": str(storage / "runpod" / "resource-profile.json"),
                   "BRIDGE_MEMORY_MODE": config.get("memory_mode", "auto"),
                   "IMAGE_JOB_DIR": str(storage / "jobs" / "images"), "VIDEO_JOB_DIR": str(storage / "jobs" / "videos"),
                   "RUNPOD_LOG_DIR": str(storage / "logs"), "GPU_INDEX": str(config.get("gpu_index", "0")),
                   "PYTHONPATH": str(BRIDGE)}
            existing["bridge"] = _spawn(storage, "bridge", config["bridge_python"], BRIDGE / "main.py", [], env)
            started.append("bridge")
            save_state(storage, existing)
            _wait_health(f"http://127.0.0.1:{config['bridge_port']}/health", existing["bridge"])
    except BaseException:
        for name in reversed(started):
            _stop_record(existing.pop(name))
        save_state(storage, existing)
        raise
    print(f"Authenticated Bridge ready at http://127.0.0.1:{config['bridge_port']}/v1")
    print("For phone/iPad access, expose only the Bridge through an authenticated HTTPS/private tunnel. ComfyUI remains loopback only.")


def stop(storage, target="all"):
    state = read_state(storage)
    for name in ("bridge", "comfyui") if target == "all" else ("bridge",):
        if name in state:
            _stop_record(state[name])
            del state[name]
    save_state(storage, state)
    print("Stopped owned services. Models, job records, results and private settings preserved.")


def update(storage, config):
    # Update code with git pull --ff-only separately. No reset, clean, checkout or model downloads.
    state = read_state(storage)
    was_running = "bridge" in state and identity_process(state["bridge"]) is not None
    stop(storage, "bridge")
    try:
        run([config["bridge_python"], "-m", "pip", "install", "-r", BRIDGE / "requirements.txt", "psutil>=5.9,<8"])
    finally:
        if was_running:
            start(storage, config)
    print("Bridge dependencies updated. Installed ComfyUI revision, models and jobs were preserved.")


def main():
    parser = argparse.ArgumentParser(description="AI-CODE-CHAT Local GPU Worker")
    parser.add_argument("command", choices=("setup", "doctor", "start", "stop", "status", "update"))
    parser.add_argument("--storage", type=Path, default=DEFAULT_STORAGE)
    parser.add_argument("--comfy-path")
    parser.add_argument("--comfy-python")
    parser.add_argument("--comfy-ref", default="master")
    parser.add_argument("--models")
    parser.add_argument("--checkpoint")
    parser.add_argument("--torch-index-url")
    parser.add_argument("--gpu-index", default="0")
    parser.add_argument("--bridge-port", type=int, default=8001)
    parser.add_argument("--comfy-port", type=int, default=8188)
    args = parser.parse_args()
    storage = args.storage.expanduser().resolve()
    try:
        if args.command == "setup":
            with lifecycle_lock(storage):
                setup(args)
            return 0
        config = load_config(storage)
        # Shell/PowerShell wrappers need no globally installed third-party modules.
        if Path(sys.executable).absolute() != Path(config["bridge_python"]).absolute():
            return subprocess.call([config["bridge_python"], str(Path(__file__).resolve()), *sys.argv[1:]])
        with lifecycle_lock(storage):
            if args.command == "doctor":
                doctor(storage, config)
            elif args.command == "start":
                start(storage, config)
            elif args.command == "stop":
                stop(storage)
            elif args.command == "update":
                update(storage, config)
            else:
                state = read_state(storage)
                print(json.dumps({name: "running" if identity_process(state.get(name, {})) else "stopped"
                                  for name in ("bridge", "comfyui")}, indent=2))
        return 0
    except (Exception, KeyboardInterrupt) as exc:
        # Avoid dumping environment, subprocess output or request data.
        print(f"Worker {args.command} failed: {str(exc)[:300]}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
