"""Portable proofs for catalogued objects on a trusted, authenticated mount.

A receipt is produced only after a full SHA-256 read of the mounted object.
Never use a Pod, mount number, inode or device in the portable identity. File
metadata detects ordinary replacement, not a hostile writer controlling the
store and its receipts. An explicit audit always reads the bytes.
"""
from contextlib import contextmanager
import errno
import fcntl
import hashlib
import json
import os
import secrets
import stat
import time

import global_volume as gv

DIRECTORY = "aicc-model-receipts-v1"


def metadata(volume, path, asset):
    volume.check()
    if path.parent != volume.directory or path.resolve() != path:
        raise ValueError("unsafe model object")
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size != asset.size:
        raise ValueError("invalid model object metadata")
    return dict(schema=2, volume=volume.volume_id, object=path.name, size=info.st_size,
                mtime=info.st_mtime_ns, ctime=info.st_ctime_ns, sha256=asset.sha256)


def reusable(record):
    # Some object mounts expose whole seconds only. A hash that *started*
    # in the same timestamp tick as the write is not a reusable observation.
    mtime, ctime = record["mtime"], record["ctime"]
    return (mtime > 0 and ctime > 0 and (mtime % 10**9 != 0 or ctime % 10**9 != 0
            or max(mtime, ctime) + 10**9 <= time.time_ns()))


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


@contextmanager
def writer_lock(volume, asset, writable):
    """Serialize cooperating writers where supported. Correctness never
    depends on distributed flock or rename support from an object mount."""
    lock = None
    if writable:
        try:
            fd = directory(volume, create=True)
            try:
                lock = os.open(asset.sha256 + ".lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=fd)
            finally:
                os.close(fd)
            fcntl.flock(lock, fcntl.LOCK_EX)
        except OSError:
            if lock is not None:
                os.close(lock)
                lock = None
            volume.check_live()
    try:
        yield
    finally:
        if lock is not None:
            os.close(lock)


def read(fd, name, record):
    try:
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as fp:
            info = os.fstat(fp.fileno())
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 8192:
                return False
            return json.loads(fp.read(8193)) == record
    except (OSError, ValueError, RecursionError):
        return False


def legacy(fd, record):
    # v1 included the full digest + volume + immutable object + length + mtime,
    # but no ctime. An earlier mtime than ctime can mean a preserved timestamp
    # replacement. Only bridge it if the original receipt itself postdates
    # both file clocks, on the same trusted mount, outside any coarse tick.
    prior = {k: v for k, v in record.items() if k not in ("schema", "ctime")}
    name = identity(prior)
    if not read(fd, name, prior):
        return False
    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    stamps = [record["mtime"], record["ctime"]]
    if not stat.S_ISREG(info.st_mode) or info.st_mtime_ns > time.time_ns():
        return False
    tick = 10**9 if any(t % 10**9 == 0 for t in stamps + [info.st_mtime_ns]) else 1
    return max(stamps) + tick <= min(info.st_mtime_ns, info.st_ctime_ns)


def valid(volume, record, *, promote=False):
    if os.environ.get("AICC_VERIFY_FULL") == "1" or not reusable(record):
        return False
    try:
        fd = directory(volume)
        try:
            name = identity(record)
            if read(fd, name, record):
                return True
            if any(n.startswith(name + ".") and n.endswith(".commit") and read(fd, n, record)
                   for n in os.listdir(fd)):
                return True
            if legacy(fd, record):
                if promote:
                    save(volume, record)
                    print("[model] migrated SHA-256 v1 → v2", record["object"])
                return True
            return False
        finally:
            os.close(fd)
    except (OSError, ValueError):
        volume.check_live()
        return False


def save(volume, record):
    if not reusable(record):
        print("[model] unstable timestamps; next launch must verify SHA-256")
        return
    try:
        fd = directory(volume, create=True)
        try:
            name = identity(record)
            if read(fd, name, record):
                return
            # Unique names also work on mounts with create-on-close semantics.
            temp = name + "." + secrets.token_hex(16) + ".commit"
            payload = json.dumps(record, sort_keys=True).encode()
            with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                   0o600, dir_fd=fd), "wb") as fp:
                fp.write(payload)
                fp.flush()
                try:
                    os.fsync(fp.fileno())
                except OSError as exc:
                    if exc.errno not in (errno.EINVAL, errno.ENOTSUP, errno.ENOSYS):
                        raise
            try:
                os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
                os.fsync(fd)
            except OSError:
                # A concurrent Pod may have completed the identical record.
                if not (read(fd, name, record) or read(fd, temp, record)):
                    raise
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
