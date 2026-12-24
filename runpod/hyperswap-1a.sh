#!/usr/bin/env bash
legacy() (
  set -Eeuo pipefail
  local tmp
  tmp="$(mktemp /tmp/aicc.XXXXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  export AICC_MODEL="hyperswap" AICC_REF="main"
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$AICC_REF/runpod/install.sh" -o "$tmp"
  bash "$tmp" "$@"
)
if [[ -z "${AICC_HOME:-}" ]]; then legacy "$@"; exit $?; fi
# Dedicated GPU Pod: installs the official FaceFusion release without modifying its safety checks.
main() (
  set -Eeuo pipefail
  umask 077
  export GIT_TERMINAL_PROMPT=0
  root=$AICC_LOCAL_ROOT/runpod/hyperswap
  repo=https://github.com/facefusion/facefusion.git
  tag=3.10.1
  for cmd in curl git python3.12 nvidia-smi ss flock mountpoint realpath ffmpeg; do
    command -v "$cmd" >/dev/null || { echo "Missing $cmd; use a Python 3.12 CUDA 12 PyTorch Pod" >&2; exit 1; }
  done
  [[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || { echo "Run inside your RunPod" >&2; exit 1; }
  mkdir -p "$root/tmp"
  temp="$(mktemp -d)"
  trap 'rm -rf -- "$temp"' EXIT
  cp "$AICC_HOME/hyperswap_api.py" "$AICC_HOME/bridge/pod_pair.py" "$AICC_HOME/bridge/resource_manager.py" "$AICC_HOME/bridge/gpu_control.py" "$temp/"
  source "$AICC_HOME/monitor.sh"
  port="$AICC_PUBLIC_PORT"
  monitor_install "$port"
  source "$AICC_HOME/runtime-cache.sh"
  base_python="$(command -v python3.12)"
  echo "[2/5] Install pinned FaceFusion release"
  if [[ ! -d "$root/facefusion/.git" ]]; then runtime_restore facefusion-code "$root/facefusion" 816ece1dace81bb70ba670e35f5cc997dfb490a0 checkout "$base_python" || true; fi
  if [[ ! -e "$root/facefusion/.git" ]]; then
    git clone --depth 1 --branch "$tag" "$repo" "$temp/code"
    cp -an "$temp/code/." "$root/facefusion/"
  fi
  [[ ! -L "$root/facefusion" && "$(git -C "$root/facefusion" remote get-url origin)" == "$repo" ]] || exit 1
  [[ "$(git -C "$root/facefusion" describe --tags --exact-match HEAD)" == "$tag" ]] || exit 1
  [[ "$(git -C "$root/facefusion" rev-parse HEAD)" == 816ece1dace81bb70ba670e35f5cc997dfb490a0 ]] || exit 1
  git -C "$root/facefusion" diff --quiet HEAD || { echo "FaceFusion checkout has local edits" >&2; exit 1; }
  runtime_save facefusion-code "$root/facefusion" 816ece1dace81bb70ba670e35f5cc997dfb490a0 checkout "$base_python"
  export PATH="$root/venv/bin:$PATH"
  stamp="$(python3.12 -V)-$tag-$(sha256sum "$AICC_HOME/hyperswap-1a.sh" | cut -d' ' -f1)"
  if [[ ! -e "$root/venv" ]]; then runtime_restore facefusion-env "$root/venv" "$stamp" tree "$base_python" || true; fi
  hash -r
  if [[ -x "$root/venv/bin/python" && -f "$root/venv/.installed" && "$(<"$root/venv/.installed")" == "$stamp" ]] &&
     python -m pip check; then
    echo 'ใช้ FaceFusion และ dependencies ที่ตรวจแล้ว'
  else
    source "$AICC_HOME/create-venv.sh"
    create_local_venv "$base_python" "$root/venv"
    hash -r
    python -m pip install --upgrade pip
    (
      cd "$root/facefusion"
      python install.py cuda@12 --skip-conda
    )
    python -m pip install 'onnxruntime-gpu[cuda,cudnn]==1.24.4' 'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'Pillow>=10.3' 'segno==1.6.6' 'httpx>=0.27,<1'
    python -m pip check
    printf '%s\n' "$stamp" > "$root/venv/.installed"
  fi
  # Make CUDA libraries installed by pip visible to the inference subprocess.
  libs="$(python -c 'import glob,sysconfig; print(":".join(glob.glob(sysconfig.get_paths()["purelib"]+"/nvidia/*/lib")))')"
  original_ld="${LD_LIBRARY_PATH:-}"
  export LD_LIBRARY_PATH="$libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  # Provider registration alone does not prove that CUDA/cuDNN can load.
  # Exercise a tiny in-memory graph without opening any model files.
  python - <<'PYTHON'
import numpy as np
from onnx import TensorProto, helper
import onnxruntime as ort

provider = "CUDAExecutionProvider"
if provider not in ort.get_available_providers():
    raise SystemExit("HyperSwap ไม่พบ CUDAExecutionProvider")
def matrix(name):
    return helper.make_tensor_value_info(name, TensorProto.FLOAT, [4, 4])
graph = helper.make_graph([helper.make_node("MatMul", ["a", "b"], ["c"])],
                          "cuda_check", [matrix("a"), matrix("b")], [matrix("c")])
model = helper.make_model(graph, ir_version=8, opset_imports=[helper.make_opsetid("", 17)])
options = ort.SessionOptions()
options.add_session_config_entry("session.disable_cpu_ep_fallback", "1")
session = ort.InferenceSession(model.SerializeToString(), sess_options=options, providers=[provider])
data = np.ones((4, 4), dtype=np.float32)
if session.get_providers()[0] != provider or not np.all(session.run(None, {"a": data, "b": data})[0] == 4):
    raise SystemExit("HyperSwap ทดสอบ CUDA ไม่ผ่าน")
print("HyperSwap ทดสอบคำนวณผ่าน CUDA แล้ว")
PYTHON
  echo "[3/5] Check pinned FaceFusion CLI"
  (
    cd "$root/facefusion"
    python facefusion.py headless-run --help > "$temp/help"
    grep -q hyperswap_1a_256 "$temp/help"
  )
  ( if [[ -n "$original_ld" ]]; then export LD_LIBRARY_PATH="$original_ld"; else unset LD_LIBRARY_PATH; fi
    runtime_save facefusion-env "$root/venv" "$stamp" tree "$base_python" )
  echo "[4/5] Start private API with local random key"
  install -m 600 "$temp/hyperswap_api.py" "$temp/pod_pair.py" "$temp/resource_manager.py" "$temp/gpu_control.py" "$root/"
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
  # FaceFusion 3.10.1 uses curl for provider discovery and missing weights.
  # Scope offline curl to its inference subprocess, retaining all upstream content checks.
  mkdir -p "$root/offline"
  printf '%s\n' 'proto = "-all"' > "$root/offline/.curlrc"
  export HYPERSWAP_HOME="$root"
  cd "$root"
  handoff_api
  python3 "$AICC_HOME/port_cleanup.py" "$port"
  host=0.0.0.0
  if [[ "${AICC_SHARE:-0}" == 1 ]]; then host=127.0.0.1; fi
  nohup python -m uvicorn hyperswap_api:app --host "$host" --port "$port" --no-access-log > "$root/server.log" 2>&1 </dev/null 9>&- &
  pid=$!
  printf '%s\n' "$pid" > "$root/server.pid"
  for i in {1..40}; do
    curl -q --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && break
    kill -0 "$pid" 2>/dev/null || { echo "API failed; see $root/server.log" >&2; exit 1; }
    sleep 1
  done
  echo "[5/5] Verify API authentication"
  python - "$root" <<'PY'
import json, os, sys, time, urllib.request, urllib.error
from pathlib import Path
key = (Path(sys.argv[1]) / "api.key").read_text().strip()
port = int(os.environ["AICC_PUBLIC_PORT"])
local_url = f"http://127.0.0.1:{port}"
public = f"https://{os.environ['RUNPOD_POD_ID']}-{port}.proxy.runpod.net"
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None
for base in ([local_url] if os.environ.get("AICC_SHARE") == "1" else [local_url, public]):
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
if os.environ.get("AICC_SWAP_CONSENT") == "1":
    import base64, io
    from PIL import Image
    data = {"consent": True, "model": "hyperswap_1a_256"}
    for field, var in (("source_image","AICC_SWAP_SOURCE"), ("target_image","AICC_SWAP_TARGET")):
        path = Path(os.environ[var])
        if not path.is_file() or path.stat().st_size > 8 * 1024**2:
            raise SystemExit("ใช้ภาพที่ได้รับอนุญาต ขนาดไม่เกิน 8 MiB")
        data[field] = base64.b64encode(path.read_bytes()).decode()
    req = urllib.request.Request(local_url + "/v1/images/face-swap",
          data=json.dumps(data).encode(), headers={"Authorization":"Bearer "+key,"Content-Type":"application/json"})
    local = urllib.request.build_opener(NoRedirect(), urllib.request.ProxyHandler({}))
    with local.open(req, timeout=270) as response:
        result = json.load(response)
    if not result.get("ai_modified"):
        raise RuntimeError("ไม่ได้รับผลลัพธ์จาก FaceFusion")
    with Image.open(io.BytesIO(base64.b64decode(result["data"][0]["b64_json"], validate=True))) as im:
        im.verify()
else:
    print("API READY (inference still needs a consented image pair test)")
if os.environ.get("AICC_SHARE") != "1":
    print("URL     " + public + "/v1")
    print("API Key " + key)
print("Model   hyperswap_1a_256")
PY
)
main "$@"
