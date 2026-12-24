"""Only cache opt-in, pinned public Git checkouts under managed node names."""
from pathlib import Path
import os
import re
import subprocess
import sys
import tempfile


def pins(spec):
    seen = set()
    for item in spec.split(",") if spec else []:
        match = re.fullmatch(r"([a-zA-Z0-9][\w.-]{0,60})/([a-zA-Z0-9][\w.-]{0,80})@([a-f0-9]{40})", item, re.ASCII)
        if not match or match[2].lower() in seen:
            raise ValueError("AICC_COMFY_NODES expects owner/repo@40-character-commit")
        owner, repo, sha = match.groups()
        seen.add(repo.lower())
        yield f"https://github.com/{owner}/{repo}.git", repo, sha


def install(comfy, manifest):
    root = Path(os.environ["AICC_LOCAL_ROOT"])
    base = comfy / "custom_nodes"
    if base.resolve() != base or not base.is_relative_to(root):
        raise ValueError("unsafe custom_nodes root")
    base.mkdir(exist_ok=True)
    managed = []
    # Install only the checked-in code. No external requirements or model files.
    if os.environ.get("AICC_PROFILE") in ("duo", "image", "video", "sulphur") and os.environ.get("AICC_PAINT_NODES", "1") == "1":
        target = base / "aicc_paint_v1"
        if target.resolve() != target or target.is_symlink():
            raise ValueError("unsafe bundled node path")
        target.mkdir(exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=target, delete=False) as file:
            file.write(Path(__file__).with_name("paint_nodes.py").read_bytes())
        os.replace(file.name, target / "__init__.py")
        managed.append(target.name)
    for url, repo, sha in pins(os.environ.get("AICC_COMFY_NODES", "")):
        name = "aicc_" + repo.replace("-", "_").replace(".", "_") + "_" + sha[:12]
        target = base / name
        component = "node-" + sha[:12]
        if target.resolve() != target or target.is_symlink():
            raise ValueError("unsafe node path")

        def cache(action):
            subprocess.run([sys.executable, Path(__file__).with_name("runtime_cache.py"), action, component,
                            str(target.relative_to(root)), url + "@" + sha, "checkout"], check=False)

        if not target.exists():
            cache("restore")
        if not target.exists():
            with tempfile.TemporaryDirectory(dir=base) as tmp:
                stage = Path(tmp) / "src"
                subprocess.run(["git", "init", "-q", stage], check=True)
                subprocess.run(["git", "-C", stage, "fetch", "--depth=1", url, sha], check=True)
                subprocess.run(["git", "-C", stage, "checkout", "--detach", sha], check=True)
                stage.rename(target)
        git = ["git", "-C", str(target)]
        if subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip() != sha:
            raise ValueError("wrong custom node revision")
        subprocess.run([*git, "diff", "--quiet", "HEAD"], check=True)
        if not (target / "__init__.py").is_file():
            raise ValueError("expected ComfyUI node package")
        cache("save")
        managed.append(name)
    manifest.write_text("".join(name + "\n" for name in managed))


if __name__ == "__main__":
    install(Path(sys.argv[1]), Path(sys.argv[2]))
