"""Immutable runtime archives for the authenticated Runpod Global/Network mount.

Global is eventually consistent and has no POSIX locks/rename/permissions.
Never execute code there. Publish an independent archive then a small receipt;
restore only a complete, size- and SHA-256-verified archive onto the Pod disk.
Only attach a volume whose writers you trust: hashes detect corruption, not
malicious writers. Do not archive models, credentials, service state or outputs.
"""
from __future__ import annotations

import contextlib
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import stat
import subprocess
import sys
import sysconfig
import tarfile
import tempfile
import time

import global_volume as gv

DIRECTORY = "aicc-runtime-v1"
CHUNK = 8 * 1024 * 1024
SCHEMA = 1


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def digest(value):
    return hashlib.sha256(value).hexdigest()


def command(*args):
    try:
        return subprocess.check_output(args, stderr=subprocess.DEVNULL, text=True, timeout=15).strip()
    except (OSError, subprocess.SubprocessError):
        return None


def cpu_features():
    cpu = Path("/proc/cpuinfo").read_text()
    return next((line.split(":", 1)[1].split() for line in cpu.splitlines()
                 if line.startswith("flags") and ":" in line), [])


def fingerprint(local, component, relative, recipe):
    # Cache environment discovery only inside the locked install. Never reuse
    # a profile across changes in interpreter, hardware session or loader paths.
    from bridge.resource_manager import startup_probe
    key = [str(local), sys.executable, sys.prefix, os.getenv("GPU_INDEX", "0"),
           os.getenv("CUDA_HOME"), os.getenv("CUDA_PATH"), os.getenv("AICC_RUNTIME_TEMPLATE_ID")]
    base = startup_probe("environment", key, environment)
    return {**base, "component": component, "path": relative, "root": str(local), "recipe": recipe}


def environment():
    # Same compute capability can reuse a build on a different GPU model.
    # Exact driver/toolkit/system ABI matching is deliberately conservative.
    gpu = command("nvidia-smi", "-i", os.environ.get("GPU_INDEX", "0"), "--query-gpu=compute_cap,driver_version",
                  "--format=csv,noheader,nounits")
    if not gpu or not re.fullmatch(r"\d+\.\d+,\s*\d+(?:\.\d+)+", gpu):
        raise ValueError("could not verify GPU or driver")
    flags = cpu_features()
    packages = sorted((d.metadata.get("Name", "").lower(), d.version)
                      for d in importlib.metadata.distributions())
    system = command("dpkg-query", "-W", "-f=${Package}=${Version}\n")
    return {
        "schema": SCHEMA, "gpu": gpu,
        "nvcc": command("nvcc", "--version"), "compiler": command("g++", "--version"),
        "os": Path("/etc/os-release").read_text(), "machine": platform.machine(),
        "libc": platform.libc_ver(), "cpu_flags": sorted(f for f in flags if f.startswith(
            ("sse", "ssse", "avx", "amx", "fma", "f16c", "bmi", "popcnt", "aes", "pclmulqdq"))),
        "python": [sys.version, sys.executable, str(Path(sys.executable).resolve()),
                   sys.prefix, sysconfig.get_config_var("SOABI")],
        "packages": digest(canonical(packages)), "system": digest((system or "").encode()),
        "cuda_home": os.environ.get("CUDA_HOME"), "cuda_path": os.environ.get("CUDA_PATH"),
        "ld_library_path": os.environ.get("LD_LIBRARY_PATH"),
        "template": os.environ.get("AICC_RUNTIME_TEMPLATE_ID", ""),
    }


def compatible_records(fd, profile):
    key = digest(canonical(profile))
    yield from receipts(fd, key)
    # Only the location of the same pinned moderation wheel changed. Check
    # the exact prior recipe as a fallback, retaining every other constraint.
    if isinstance(profile, dict) and profile.get("component") in ("comfyui-env", "comfyui-cu130-env", "bridge-env"):
        recipe = profile["recipe"]
        current = "7fe8fcbf8b8e120c064d9891058940963c556de3aed743323ee340fd6505486d  -"
        previous = "4106bd6c5dfaaa634f31ba1528f45a6fd14f70783759c354b30bcf4b60dfb490  -"
        if recipe.endswith(current):
            prior = {**profile, "recipe": recipe[:-len(current)] + previous}
            yield from receipts(fd, digest(canonical(prior)))
    # v1 used all CPU flags, including unrelated power-management flags.
    # Retain access to every exact v1 hit after updating the installer.
    if isinstance(profile, dict) and "cpu_flags" in profile:
        old = digest(canonical({**profile, "cpu_flags": sorted(cpu_features())}))
        if old != key:
            yield from receipts(fd, old)


def bound_volume(local):
    if gv.pod_disk_only() or os.environ.get("AICC_RUNTIME_CACHE", "on") == "off":
        return None
    status = os.environ.get("AICC_STATUS")
    if not status:
        return None
    state = json.loads(Path(status).read_text())
    gv.check_runtime(local, state)
    if state["mode"] == "ephemeral":
        return None
    mount = Path(state["mountPath"])
    return gv.Volume(mount, gv.mounts()[mount], state["volumeId"], mode=state["mode"])


@contextlib.contextmanager
def cache_directory(volume, create=False):
    volume.check()
    path = volume.path / DIRECTORY
    if path.resolve() != path or any(m.is_relative_to(path) for m in gv.mounts()):
        raise ValueError("unsafe runtime cache directory")
    if create:
        parent = volume.open_directory(volume.path)
        try:
            try:
                os.mkdir(DIRECTORY, dir_fd=parent)
            except FileExistsError:
                pass
        finally:
            os.close(parent)
    fd = volume.open_directory(path)
    try:
        yield fd
        volume.check_live()
    finally:
        os.close(fd)


def open_read(fd, name):
    return os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd), "rb")


def open_write(fd, name):
    return os.fdopen(os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                            0o600, dir_fd=fd), "wb")


def receipts(fd, key):
    pattern = re.compile(rf"{key}-([0-9a-f]{{32}})\.json")
    valid = []
    for name in os.listdir(fd):
        match = pattern.fullmatch(name)
        if not match:
            continue
        try:
            with open_read(fd, name) as fp:
                record = json.loads(fp.read(8193))
            archive = name[:-5] + ".tar.gz"
            if (record.get("key") != key or record.get("archive") != archive
                    or not re.fullmatch("[0-9a-f]{64}", record.get("sha256", ""))
                    or type(record.get("size")) is not int or record["size"] <= 0):
                continue
            info = os.stat(archive, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISREG(info.st_mode) and info.st_size == record["size"]:
                valid.append(record)
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    yield from sorted(valid, key=lambda r: r.get("created_ns") if type(r.get("created_ns")) is int else 0, reverse=True)


def copy_hash(src, dst, volume):
    h = hashlib.sha256()
    count = 0
    checked = time.monotonic()
    while chunk := src.read(CHUNK):
        if dst.write(chunk) != len(chunk):
            raise OSError("short cache write")
        h.update(chunk)
        count += len(chunk)
        if time.monotonic() - checked > 2:
            volume.check_live()
            checked = time.monotonic()
    volume.check_live()
    return count, h.hexdigest()


def target_path(local, relative):
    path = local / relative
    if (Path(relative).is_absolute() or ".." in Path(relative).parts or path == local
            or path.resolve() != path or not path.is_relative_to(local)):
        raise ValueError("unsafe runtime destination")
    return path


def archive_tree(path, dest, checkout=False):
    with tarfile.open(dest, "w:gz", compresslevel=1) as tar:
        if checkout:
            # Only Git metadata and tracked code. The managed model store may
            # already have populated untracked weights under this checkout.
            names = subprocess.check_output(["git", "-C", str(path), "ls-files", "-z"])
            tar.add(path / ".git", arcname="payload/.git")
            for raw in names.split(b"\0"):
                if raw:
                    name = os.fsdecode(raw)
                    member = target_path(path, name)
                    tar.add(member, arcname="payload/" + name, recursive=False)
        else:
            tar.add(path, arcname="payload")


def safe_filter(member, destination):
    # venv interpreters may be absolute links back to the exact base Python.
    # No other external links, special files, traversal or unsafe permissions.
    if member.issym() and os.path.isabs(member.linkname):
        allowed = {sys.executable, sys._base_executable,
                   str(Path(sys.executable).resolve()), str(Path(sys._base_executable).resolve())}
        if member.linkname not in allowed:
            raise tarfile.FilterError("unexpected external link")
        copy = member.replace(linkname="python", deep=False)
        tarfile.data_filter(copy, destination)
        return member.replace(uid=None, gid=None, uname=None, gname=None, mode=None)
    return tarfile.data_filter(member, destination)


def install_archive(archive, target, checkout=False):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".runtime-", dir=target.parent) as stage:
        stage = Path(stage)
        with tarfile.open(archive, "r:gz") as tar:
            tar.extractall(stage, filter=safe_filter)
        payload = stage / "payload"
        if not payload.is_dir() or payload.is_symlink():
            raise ValueError("invalid runtime archive")
        if not target.exists():
            payload.rename(target)
            return
        if not checkout or (target / ".git").exists():
            raise ValueError("runtime already exists")
        # ComfyUI/FaceFusion may contain models first. Never replace those or
        # another existing file; publish .git last so a partial restore is not a checkout.
        entries = sorted(payload.rglob("*"), key=lambda p: (p.relative_to(payload).parts[0] == ".git", len(p.parts)))
        for src in entries:
            relative = src.relative_to(payload)
            if relative.parts[0] == ".git":
                continue
            dst = target_path(target, str(relative))
            if dst.exists() and not (src.is_dir() and dst.is_dir()):
                raise ValueError("checkout restore would replace an existing file")
        for src in entries:
            relative = src.relative_to(payload)
            if relative.parts[0] == ".git":
                continue
            dst = target_path(target, str(relative))
            if src.is_dir() and not src.is_symlink():
                dst.mkdir(exist_ok=True)
            else:
                src.rename(dst)
        (payload / ".git").rename(target / ".git")


def restore(local, volume, component, relative, recipe, checkout=False):
    target = target_path(local, relative)
    if target.exists() and (not checkout or (target / ".git").exists()):
        return False
    if os.environ.get("AICC_RUNTIME_CACHE") == "refresh":
        return False
    profile = fingerprint(local, component, relative, recipe)
    key = digest(canonical(profile))
    start = time.monotonic()
    rejected = local / "tmp" / ("runtime-reject-" + key)
    try:
        with cache_directory(volume) as fd:
            for record in compatible_records(fd, profile):
                try:
                    with tempfile.TemporaryDirectory(prefix="runtime-", dir=local / "tmp") as tmp:
                        archive = Path(tmp) / "runtime.tar.gz"
                        with open_read(fd, record["archive"]) as src, archive.open("wb") as dst:
                            size, sha = copy_hash(src, dst, volume)
                        if (size, sha) != (record["size"], record["sha256"]):
                            raise ValueError("runtime archive checksum mismatch")
                        install_archive(archive, target, checkout)
                    rejected.unlink(missing_ok=True)
                    print(f"[runtime] HIT {component} read={size} bytes seconds={time.monotonic()-start:.2f} key={key}", flush=True)
                    return True
                except (OSError, ValueError, tarfile.TarError) as exc:
                    rejected.touch()
                    print(f"[runtime] rejected {component}: {type(exc).__name__}", flush=True)
    except FileNotFoundError:
        pass
    print(f"[runtime] MISS {component} key={key}", flush=True)
    return False


def save(local, volume, component, relative, recipe, checkout=False):
    writer = os.environ.get("AICC_RUNTIME_WRITER_POD") or os.environ.get("AICC_WRITER_POD")
    if writer and writer != os.environ.get("RUNPOD_POD_ID"):
        print("[runtime] read-only Pod; not publishing cache")
        return
    profile = fingerprint(local, component, relative, recipe)
    key = digest(canonical(profile))
    target = target_path(local, relative)
    start = time.monotonic()
    rejected = local / "tmp" / ("runtime-reject-" + key)
    with cache_directory(volume, create=True) as fd:
        if os.environ.get("AICC_RUNTIME_CACHE") != "refresh" and not rejected.exists() and next(compatible_records(fd, profile), None):
            return
        # A random generation never overwrites another Pod's object. The
        # receipt is a commit marker, not a distributed lock.
        stem = key + "-" + secrets.token_hex(16)
        name = stem + ".tar.gz"
        with tempfile.TemporaryDirectory(prefix="runtime-", dir=local / "tmp") as tmp:
            archive = Path(tmp) / "runtime.tar.gz"
            archive_tree(target, archive, checkout)
            with archive.open("rb") as src, open_write(fd, name) as dst:
                size, sha = copy_hash(src, dst, volume)
            if size != archive.stat().st_size:
                raise OSError("incomplete archive")
            volume.check_live()
            with open_write(fd, stem + ".json") as fp:
                fp.write(canonical(dict(key=key, archive=name, size=size, sha256=sha,
                    component=component, created_ns=time.time_ns(), recipe_sha256=digest(recipe.encode()),
                    gpu=profile.get("gpu") if isinstance(profile, dict) else None,
                    python=platform.python_version(), os=platform.system(), machine=platform.machine())))
        rejected.unlink(missing_ok=True)
        print(f"[runtime] SAVED {component} write={size} bytes seconds={time.monotonic()-start:.2f} key={key}", flush=True)


def status(local, component, state):
    # One installer holds the Pod bootstrap lock. Status stays on the Pod.
    path = local / "runpod/runtime-status.json"
    try:
        rows = json.loads(path.read_text()) if path.is_file() else {}
        if not isinstance(rows, dict):
            rows = {}
        if component in rows and state == "LOCAL":
            return
        rows[component] = state
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
            handle.write(canonical(rows))
        os.replace(handle.name, path)
    except (OSError, ValueError):
        pass


def main():
    action, component, relative, recipe, kind = sys.argv[1:]
    local = Path(os.environ["AICC_LOCAL_ROOT"])
    if not re.fullmatch("[a-z0-9-]+", component) or kind not in ("tree", "checkout"):
        raise ValueError("invalid runtime component")
    volume = bound_volume(local)
    if volume is None:
        status(local, component, "OFF")
        return 1 if action == "restore" else 0
    if action == "restore":
        hit = restore(local, volume, component, relative, recipe, kind == "checkout")
        status(local, component, "HIT" if hit else
               "REBUILD" if os.environ.get("AICC_RUNTIME_CACHE") == "refresh" else "MISS")
        return 0 if hit else 1
    if action == "save":
        save(local, volume, component, relative, recipe, kind == "checkout")
        status(local, component, "REBUILD" if os.environ.get("AICC_RUNTIME_CACHE") == "refresh" else "LOCAL")
        return 0
    raise ValueError("invalid runtime action")


if __name__ == "__main__":
    gv.force_pod_disk()
    try:
        sys.exit(main())
    except (OSError, RuntimeError, ValueError, tarfile.TarError, subprocess.SubprocessError) as exc:
        if len(sys.argv) == 6:
            status(Path(os.environ["AICC_LOCAL_ROOT"]), sys.argv[2], "ERROR")
        # A cache failure must not make a previously supported cold install fail.
        print(f"[runtime] unavailable: {type(exc).__name__}", file=sys.stderr)
        sys.exit(1)
