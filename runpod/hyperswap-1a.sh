#!/usr/bin/env bash
# Dedicated GPU Pod: installs the official FaceFusion release without modifying its safety checks.
main() (
  set -Eeuo pipefail
  umask 077
  export GIT_TERMINAL_PROMPT=0
  root=/workspace/runpod/hyperswap
  repo=https://github.com/facefusion/facefusion.git
  tag=3.10.1
  ref="${HYPERSWAP_REF:-main}"
  [[ "$ref" == "main" || "$ref" == "codex/private-hyperswap" || "$ref" =~ ^[a-f0-9]{40}$ ]] || exit 2
  raw="https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$ref/runpod"
  for cmd in curl git python3.12 nvidia-smi ss flock mountpoint realpath ffmpeg ffprobe; do
    command -v "$cmd" >/dev/null || { echo "Missing $cmd; use a Python 3.12 CUDA 12 PyTorch Pod" >&2; exit 1; }
  done
  [[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || { echo "Run inside your RunPod" >&2; exit 1; }
  mountpoint -q /workspace && [[ -w /workspace && "$(realpath -m "$root")" == "$root" ]] || exit 1
  mkdir -p "$root/tmp"
  exec 9>/workspace/runpod/bootstrap.lock
  flock -n 9 || { echo "Another installer is active" >&2; exit 1; }
  temp="$(mktemp -d)"
  trap 'rm -rf -- "$temp"' EXIT
  echo "[1/6] Check GPU, CUDA driver, storage and codecs"
  nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv
  python3.12 - <<'CHECK'
import shutil, subprocess, sys
if sys.version_info[:2] != (3, 12) or shutil.disk_usage('/workspace').free < 12 * 1024**3:
    raise SystemExit('Requires Python 3.12 and at least 12 GiB free')
driver = subprocess.check_output(['nvidia-smi', '-i', '0', '--query-gpu=driver_version', '--format=csv,noheader'], text=True)
if int(driver.split('.')[0]) < 525:
    raise SystemExit('Requires a CUDA 12 compatible NVIDIA driver')
CHECK
  ffprobe -version >/dev/null
  ffmpeg -v error -nostdin -f lavfi -i color=s=128x128 -frames:v 1 -vf 'drawtext=text=AI' -c:v libx264 "$temp/check.mp4"
  curl -fsSL --retry 3 "$raw/bridge/pod_pair.py" -o "$temp/pod_pair.py"
  for file in chat-takeover.py hyperswap_ownership.py hyperswap_api.py hyperswap_media.py hyperswap_faces.py hyperswap_assets.py hyperswap-models.json; do
    curl -fsSL --retry 3 "$raw/$file" -o "$temp/$file"
  done
  echo "[2/6] Verify the official FaceFusion release and download pinned models"
  python3.12 -m compileall -q "$temp"
  if [[ ! -e "$root/facefusion" ]]; then
    git clone --depth 1 --branch "$tag" "$repo" "$root/facefusion"
  fi
  [[ ! -L "$root/facefusion" && "$(git -C "$root/facefusion" remote get-url origin)" == "$repo" ]] || exit 1
  [[ "$(git -C "$root/facefusion" describe --tags --exact-match HEAD)" == "$tag" ]] || exit 1
  [[ "$(git -C "$root/facefusion" rev-parse HEAD)" == "816ece1dace81bb70ba670e35f5cc997dfb490a0" ]] || exit 1
  git -C "$root/facefusion" diff --quiet HEAD || { echo "FaceFusion checkout has local edits" >&2; exit 1; }
  python3.12 "$temp/hyperswap_assets.py" "$root/facefusion/.assets/models"
  echo "[3/6] Stop only local project AI services and cancel unfinished work"
  python3.12 "$temp/chat-takeover.py" 8001 --combo --hyperswap 9>&-
  flock -n "$root/worker.lock" true || { echo "Volume still in use by another worker" >&2; exit 1; }
  echo "[4/6] Install CUDA 12 runtime and check the HyperSwap CUDA session"
  python3.12 -m venv "$root/venv"
  export PATH="$root/venv/bin:$PATH"
  python -m pip install --upgrade pip
  (
    cd "$root/facefusion"
    python install.py cuda@12 --skip-conda
  )
  python -m pip install 'onnxruntime-gpu[cuda,cudnn]==1.24.4' 'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'Pillow>=10.3,<12' 'psutil>=5.9,<8' 'segno==1.6.6'
  python -m pip check
  python - "$root/licenses.json" <<'AUDIT'
import importlib.metadata, json, sys
from pathlib import Path
packages = []
for dist in importlib.metadata.distributions():
    info = dist.metadata
    packages.append({"name": info["Name"], "version": info["Version"],
                     "license": info.get("License-Expression") or info.get("License"),
                     "classifiers": [v for v in info.get_all("Classifier", []) if v.startswith("License")]})
Path(sys.argv[1]).write_text(json.dumps(packages, indent=2))
AUDIT
  # Make CUDA libraries installed by pip visible to the inference subprocess.
  libs="$(python -c 'import glob,sysconfig; print(":".join(glob.glob(sysconfig.get_paths()["purelib"]+"/nvidia/*/lib")))')"
  export LD_LIBRARY_PATH="$libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  python -c 'import onnxruntime as ort; assert "CUDAExecutionProvider" in ort.get_available_providers(), "CUDA provider unavailable"'
  export CUDA_VISIBLE_DEVICES=0
  (
    cd "$root/facefusion"
    python facefusion.py headless-run --help > "$temp/help"
    grep -q hyperswap_1a_256 "$temp/help"
    grep -q -- '--reference-frame-number' "$temp/help"
    grep -q -- '--face-tracker-score' "$temp/help"
    python "$temp/hyperswap_faces.py" cuda check 0
  )
  echo "[5/6] Start private API with persistent random key"
  for file in pod_pair.py hyperswap_api.py hyperswap_media.py hyperswap_faces.py; do
    install -m 600 "$temp/$file" "$root/$file"
  done
  python - "$root" <<'PY'
import secrets, sys
from pathlib import Path
path = Path(sys.argv[1]) / "api.key"
if path.is_symlink():
    raise SystemExit("Unsafe API key path")
if not path.exists():
    with path.open("x") as stream:
        stream.write("sk-" + secrets.token_urlsafe(36))
path.chmod(0o600)
if len(path.read_text().strip()) < 32:
    raise SystemExit("Invalid stored API key")
PY
  export HYPERSWAP_HOME="$root" HYPERSWAP_PAIRING=1
  cd "$root"
  python hyperswap_api.py --cancel-pending
  nohup python -m uvicorn hyperswap_api:app --host 0.0.0.0 --port 8001 --no-access-log --timeout-graceful-shutdown 10 > "$root/server.log" 2>&1 </dev/null 9>&- &
  pid=$!
  printf '%s\n' "$pid" > "$root/server.pid"
  for i in {1..40}; do
    curl -fsS --max-time 2 http://127.0.0.1:8001/health >/dev/null 2>&1 && break
    kill -0 "$pid" 2>/dev/null || { echo "API failed; see $root/server.log" >&2; exit 1; }
    sleep 1
  done
  echo "[6/6] Verify local and public API authentication"
  python - "$root" <<'PY'
import json, os, sys, time, urllib.request, urllib.error
from pathlib import Path
key = (Path(sys.argv[1]) / "api.key").read_text().strip()
public = "https://" + os.environ["RUNPOD_POD_ID"] + "-8001.proxy.runpod.net"
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None
for base in ("http://127.0.0.1:8001", public):
    opener = urllib.request.build_opener(NoRedirect(), *([urllib.request.ProxyHandler({})] if base.startswith("http:") else []))
    for attempt in range(12):
        try:
            with opener.open(base + "/health", timeout=8) as response:
                assert json.load(response)["status"] == "ok"
            break
        except (OSError, ValueError, AssertionError):
            if attempt == 11:
                raise
            time.sleep(3)
    try:
        opener.open(base + "/v1/models", timeout=8)
    except urllib.error.HTTPError as error:
        if error.code != 401:
            raise
    else:
        raise RuntimeError("API unexpectedly allows unauthenticated requests")
    request = urllib.request.Request(base + "/v1/models", headers={"Authorization": "Bearer " + key})
    with opener.open(request, timeout=8) as response:
        assert any(m["id"] == "hyperswap_1a_256" for m in json.load(response)["data"])
    request = urllib.request.Request(base + "/v1/capabilities", headers={"Authorization": "Bearer " + key})
    with opener.open(request, timeout=8) as response:
        caps = json.load(response)
        if caps["protocol"] != "hyperswap.v1" or caps["provider"] != "cuda" or not {"image", "video", "detect"} <= set(caps["features"]):
            raise RuntimeError("Unexpected HyperSwap capabilities")
print("API READY · checked model hashes, CUDA session, H.264, proxy, auth and image/video API discovery")
print("Full GPU inference and output quality require a consented test. Research use only.")
print("QR PNG  /workspace/RunPod-8001.png (10 min)")
print("Renew   bash /workspace/runpod/new-qr-8001.sh")
print("URL     " + public + "/v1")
print("API Key " + key)
print("Model   hyperswap_1a_256")
PY
)
main "$@"
