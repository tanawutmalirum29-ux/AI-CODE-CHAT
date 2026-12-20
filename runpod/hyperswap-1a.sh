#!/usr/bin/env bash
# Dedicated GPU Pod: installs the official FaceFusion release without modifying its safety checks.
main() (
  set -Eeuo pipefail
  umask 077
  export GIT_TERMINAL_PROMPT=0
  root=/workspace/runpod/hyperswap
  repo=https://github.com/facefusion/facefusion.git
  tag=3.10.1
  raw=https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod
  for cmd in curl git python3.12 nvidia-smi ss flock mountpoint realpath ffmpeg; do
    command -v "$cmd" >/dev/null || { echo "Missing $cmd; use a Python 3.12 CUDA 12 PyTorch Pod" >&2; exit 1; }
  done
  [[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || { echo "Run inside your RunPod" >&2; exit 1; }
  mountpoint -q /workspace && [[ -w /workspace && "$(realpath -m "$root")" == "$root" ]] || exit 1
  mkdir -p "$root/tmp"
  exec 9>/workspace/runpod/bootstrap.lock
  flock -n 9 || { echo "Another installer is active" >&2; exit 1; }
  temp="$(mktemp -d)"
  trap 'rm -rf -- "$temp"' EXIT
  for file in stop.sh chat-takeover.py hyperswap_api.py; do
    curl -fsSL --retry 3 "$raw/$file" -o "$temp/$file"
  done
  echo "[1/5] Stop previous local AI services and cancel queued jobs"
  ENV_FILE=/workspace/runpod/source/runpod/.env bash "$temp/stop.sh" all 9>&-
  python3.12 "$temp/chat-takeover.py" 8001 --combo 9>&-
  echo "[2/5] Install pinned FaceFusion release"
  if [[ ! -e "$root/facefusion" ]]; then
    git clone --depth 1 --branch "$tag" "$repo" "$root/facefusion"
  fi
  [[ ! -L "$root/facefusion" && "$(git -C "$root/facefusion" remote get-url origin)" == "$repo" ]] || exit 1
  [[ "$(git -C "$root/facefusion" describe --tags --exact-match HEAD)" == "$tag" ]] || exit 1
  git -C "$root/facefusion" diff --quiet HEAD || { echo "FaceFusion checkout has local edits" >&2; exit 1; }
  python3.12 -m venv "$root/venv"
  export PATH="$root/venv/bin:$PATH"
  python -m pip install --upgrade pip
  (
    cd "$root/facefusion"
    python install.py cuda@12 --skip-conda
  )
  python -m pip install 'onnxruntime-gpu[cuda,cudnn]==1.24.4' 'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'Pillow>=10.3'
  python -m pip check
  # Make CUDA libraries installed by pip visible to the inference subprocess.
  libs="$(python -c 'import glob,sysconfig; print(":".join(glob.glob(sysconfig.get_paths()["purelib"]+"/nvidia/*/lib")))')"
  export LD_LIBRARY_PATH="$libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  python -c 'import onnxruntime as ort; assert "CUDAExecutionProvider" in ort.get_available_providers(), "CUDA provider unavailable"'
  echo "[3/5] Download official lite model assets and check CLI"
  (
    cd "$root/facefusion"
    python facefusion.py headless-run --help > "$temp/help"
    grep -q hyperswap_1a_256 "$temp/help"
    python facefusion.py force-download --download-scope lite
  )
  echo "[4/5] Start private API with persistent random key"
  install -m 600 "$temp/hyperswap_api.py" "$root/hyperswap_api.py"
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
  export HYPERSWAP_HOME="$root"
  cd "$root"
  nohup python -m uvicorn hyperswap_api:app --host 0.0.0.0 --port 8001 --no-access-log > "$root/server.log" 2>&1 </dev/null 9>&- &
  pid=$!
  printf '%s\n' "$pid" > "$root/server.pid"
  for i in {1..40}; do
    curl -fsS --max-time 2 http://127.0.0.1:8001/health >/dev/null 2>&1 && break
    kill -0 "$pid" 2>/dev/null || { echo "API failed; see $root/server.log" >&2; exit 1; }
    sleep 1
  done
  echo "[5/5] Verify local and public API authentication"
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
print("API READY (inference still needs a consented image pair test)")
print("URL     " + public + "/v1")
print("API Key " + key)
print("Model   hyperswap_1a_256")
PY
)
main "$@"
