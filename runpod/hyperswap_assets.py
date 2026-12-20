"""Fetch only the assets for the pinned FaceFusion profile and validate before replacing."""
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def prepare(directory):
    manifest = json.loads(Path(__file__).with_name("hyperswap-models.json").read_text())
    if directory.resolve() != directory:
        raise RuntimeError("Unsafe model directory")
    directory.mkdir(parents=True, exist_ok=True)
    for name, model in manifest.items():
        path = directory / name
        crc = path.with_suffix(".hash")
        if path.is_symlink() or crc.is_symlink():
            raise RuntimeError("Unsafe model file")
        if not path.is_file() or digest(path) != model["sha256"]:
            url = "https://github.com/facefusion/facefusion-assets/releases/download/" + model["tag"] + "/" + name
            with tempfile.TemporaryDirectory(dir=directory) as staging:
                candidate = Path(staging) / name
                subprocess.run(["curl", "-fsSL", "--proto", "=https", "--retry", "3", "--max-time", "1800",
                                url, "-o", str(candidate)], check=True)
                if digest(candidate) != model["sha256"]:
                    raise RuntimeError(f"SHA-256 mismatch: {name}")
                candidate.replace(path)
        # Official companion checksums are pinned with each SHA-256, for FaceFusion's own pre-check.
        if not crc.is_file() or crc.read_text() != model["crc32"]:
            crc.write_text(model["crc32"])
        print("verified", name, model["license"], flush=True)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
