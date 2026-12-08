"""Remove an owned ComfyUI output only after the Bridge durably copied it.

The caller must obtain ``ref`` from the history of its own prompt. This helper
never scans directories, removes inputs, clears other jobs, or touches weights.
Cleanup is best-effort: a cleanup failure must not discard a completed image.
"""
from __future__ import annotations

import logging
import os
from pathlib import Path, PurePosixPath
import stat

log = logging.getLogger("bridge.cleanup")
EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm", ".mkv", ".mov"}


def cleanup_output(ref, *, temp_dir=None, output_dir=None) -> bool:
    """Return True only when this specific regular output file was removed.

    Linux opens each parent directory with O_NOFOLLOW and unlinks via dir_fd.
    Windows rejects all symlink/reparse components before its confined unlink.
    A configured output root may itself resolve through the operator's volume
    mount; no symlink below that root is accepted. Hardlinks are never removed.
    """
    kind = getattr(ref, "type", None)
    filename = getattr(ref, "filename", None)
    subfolder = getattr(ref, "subfolder", "") or ""
    if kind not in {"temp", "output"} or not isinstance(filename, str) or not isinstance(subfolder, str):
        return False
    if (not filename or any(c in filename for c in ("/", "\\", "\x00", ":"))
            or filename in {".", ".."} or Path(filename).suffix.lower() not in EXTENSIONS):
        return False
    if "\\" in subfolder or "\x00" in subfolder or ":" in subfolder:
        return False
    relative = PurePosixPath(subfolder)
    if relative.is_absolute() or ".." in relative.parts:
        return False
    selected = (temp_dir or os.environ.get("COMFYUI_TEMP_DIR")) if kind == "temp" else (output_dir or os.environ.get("COMFYUI_OUTPUT_DIR"))
    if not selected:
        comfy = os.environ.get("COMFYUI_PATH")
        if not comfy:
            return False  # Unknown directory is not permission to guess a path.
        selected = Path(comfy) / kind
    try:
        root = Path(selected).resolve(strict=True)
        if root == Path(root.anchor) or not root.is_dir():
            return False
        if os.name != "nt" and os.open in os.supports_dir_fd and os.unlink in os.supports_dir_fd:
            flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
            descriptors = [os.open(root, flags)]
            try:
                for part in relative.parts:
                    descriptors.append(os.open(part, flags, dir_fd=descriptors[-1]))
                info = os.stat(filename, dir_fd=descriptors[-1], follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    return False
                os.unlink(filename, dir_fd=descriptors[-1])
            finally:
                for descriptor in reversed(descriptors):
                    os.close(descriptor)
        else:
            parent = root
            for part in relative.parts:
                parent = parent / part
                info = parent.lstat()
                if (not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode)
                        or getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)):
                    return False
            path = parent / filename
            info = path.lstat()
            if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_nlink != 1
                    or getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)):
                return False
            if not path.resolve(strict=True).is_relative_to(root):
                return False
            path.unlink()
        return True
    except (OSError, ValueError):
        # No filenames, configured directories, exception messages or env secrets.
        log.debug("owned output cleanup skipped")
        return False
