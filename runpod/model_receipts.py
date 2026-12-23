"""Remember verified immutable objects without writing into the model store.

The mounted Global API has no object generation ID. Treat stable size + precise
mtime and the content-addressed object name as a change detector, not a
cryptographic proof against malicious or timestamp-preserving modifications.
Missing/low-resolution metadata and explicit audits always require SHA-256.
"""
import hashlib
import json
import os
from pathlib import Path
import stat

import global_volume as gv

DIRECTORY = "aicc-model-receipts-v1"


def metadata(volume, path, asset):
    volume.check()
    if path.parent != volume.directory or path.resolve() != path:
        raise ValueError("unsafe model object")
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size != asset.size:
        raise ValueError("invalid model object metadata")
    return dict(volume=volume.volume_id, object=path.name, size=info.st_size,
                mtime=info.st_mtime_ns, sha256=asset.sha256)


def precise(record):
    return record["mtime"] > 0 and record["mtime"] % 1_000_000_000 != 0


def identity(record):
    return hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest() + ".json"


def directory(volume, create=False):
    volume.check()
    path = volume.path / DIRECTORY
    if path.resolve() != path or any(m.is_relative_to(path) for m in gv.mounts()):
        raise ValueError("unsafe verification receipt directory")
    if create:
        parent = volume.open_directory(volume.path)
        try:
            try:
                os.mkdir(DIRECTORY, dir_fd=parent)
            except FileExistsError:
                pass
        finally:
            os.close(parent)
    return volume.open_directory(path)


def valid(volume, record):
    if os.environ.get("AICC_VERIFY_FULL") == "1" or not precise(record):
        return False
    try:
        fd = directory(volume)
        try:
            with os.fdopen(os.open(identity(record), os.O_RDONLY | os.O_NOFOLLOW,
                                  dir_fd=fd), "rb") as fp:
                return json.loads(fp.read(8193)) == record
        finally:
            os.close(fd)
    except (OSError, ValueError):
        volume.check_live()
        return False


def save(volume, record):
    # Identical metadata => identical immutable receipt. No rename or shared
    # mutable index. Interrupted writes are ignored by valid().
    try:
        fd = directory(volume, create=True)
        try:
            name = identity(record)
            try:
                with os.fdopen(os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                       0o600, dir_fd=fd), "wb") as fp:
                    fp.write(json.dumps(record, sort_keys=True).encode())
            except FileExistsError:
                pass
        finally:
            os.close(fd)
        volume.check_live()
    except (OSError, ValueError):
        volume.check_live()
        print("[model] verification receipt could not be persisted", flush=True)


def local_metadata(path, asset):
    try:
        info = path.lstat()
        if stat.S_ISREG(info.st_mode) and info.st_size == asset.size:
            return [asset.sha256, str(path), info.st_dev, info.st_ino, info.st_size,
                    info.st_mtime_ns, info.st_ctime_ns]
    except FileNotFoundError:
        pass
    return None
