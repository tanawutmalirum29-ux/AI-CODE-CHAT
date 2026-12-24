"""Read-only discovery. Never import credentials, queue state or unpinned model code."""
from collections import defaultdict
import hashlib
import os
from pathlib import Path
import stat

from global_volume import DIRECTORY, mounts, pod_disk_only
from qwen_download import CHUNK


def folders(local, networks=()):
    env = os.environ
    home = Path(env.get("AICC_ORIGINAL_HOME") or Path.home())
    for base in dict.fromkeys([home, Path("/root") if os.geteuid() == 0 else home, local / "home", local, *networks]):
        for suffix in (".cache/huggingface", ".cache/modelscope", ".cache/torch", ".ollama/models",
                       ".aicc-ai", ".insightface/models", "ComfyUI/models", "models", "aicc-coder-models",
                       "coder/models", "runpod/story/models", "runpod/vision-friend/models",
                       "runpod/qwen4-prompt/models", "runpod/hyperswap/facefusion/.assets/models",
                       "facefusion/.assets/models", DIRECTORY):
            yield base / suffix
    yield Path("/usr/share/ollama/.ollama/models")
    yield Path("/facefusion/.assets/models")
    for key in ("AICC_IMPORT_DIRS", "AICC_ORIGINAL_CACHES", "OLLAMA_MODELS", "HF_HOME",
                "HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE", "TRANSFORMERS_CACHE", "MODELSCOPE_CACHE",
                "TORCH_HOME", "AICC_AI_HOME"):
        for name in env.get(key, "").split(os.pathsep):
            if name:
                yield Path(name)


class Sources:
    def __init__(self, roots, assets, exclude=None, verbose=False):
        self.sizes = defaultdict(set)
        for asset in assets:
            self.sizes[asset.size].add(asset.sha256)
        self.candidates = defaultdict(list)
        self.found = {}
        self.roots = list(dict.fromkeys(roots))
        self.exclude = exclude
        self.verbose = verbose
        self.scanned = False
        self.local_only = pod_disk_only()
        self.errors = 0

    def warn(self, error):
        self.errors += 1
        print("อ่านแหล่งเดิมไม่ได้", error.filename, error.strerror)

    def scan(self):
        seen = set()
        # Do not even enter mounted roots, including external caches nested in home.
        blocked = [p for p in mounts() if p != Path("/")] if self.local_only else []
        def on_mount(path):
            return any(path.is_relative_to(p) for p in blocked)

        for root in self.roots:
            try:
                if (not root.is_absolute() or root == Path("/") or on_mount(root) or root.resolve() != root or
                        self.exclude and root.is_relative_to(self.exclude) or not root.is_dir()):
                    continue
            except OSError as error:
                self.warn(error)
                continue
            if self.verbose:
                print("ค้นหา", root)
            for base, dirs, files in os.walk(root, onerror=self.warn):
                folder = Path(base)
                dirs[:] = [d for d in dirs if d not in {".git", "node_modules", "venvs"}
                           and folder / d != self.exclude and not on_mount(folder / d)]
                for name in files:
                    path = folder / name
                    if on_mount(path):
                        continue
                    if name.endswith((".part", ".ranges", ".incomplete")):
                        continue
                    try:
                        info = path.lstat()
                    except OSError as e:
                        self.warn(e)
                        continue
                    if not stat.S_ISREG(info.st_mode) or (info.st_dev, info.st_ino) in seen:
                        continue
                    seen.add((info.st_dev, info.st_ino))
                    if info.st_size in self.sizes:
                        self.candidates[info.st_size].append(path)
                    elif self.verbose and name.endswith((".gguf", ".safetensors", ".onnx", ".ckpt", ".pt")):
                        print("ขนาดไม่ตรงกับ catalog ข้าม", path, info.st_size)
        self.scanned = True

    def find(self, asset):
        if not self.scanned:
            self.scan()
        paths = self.candidates[asset.size]
        while paths and asset.sha256 not in self.found:
            path = paths.pop()
            try:
                if self.local_only and any(path.is_relative_to(p) for p in mounts() if p != Path("/")):
                    continue
                if path.resolve() != path:
                    continue
                digest = hashlib.sha256()
                with path.open("rb") as stream:
                    while chunk := stream.read(CHUNK):
                        digest.update(chunk)
                sha = digest.hexdigest()
                if sha in self.sizes[asset.size]:
                    self.found[sha] = path
                    print("พบไฟล์เดิม SHA-256 ตรง", path, asset.size)
                elif self.verbose:
                    print("SHA-256 ไม่ตรง ข้าม", path)
            except OSError as e:
                self.warn(e)
        return self.found.get(asset.sha256)
