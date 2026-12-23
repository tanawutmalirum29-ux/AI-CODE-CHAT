#!/usr/bin/env bash
# One-time RunPod setup. Use verified replicas on the Pod disk.
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
source "$SCRIPT_DIR/local-root.sh"
source "$SCRIPT_DIR/model-env.sh"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"
TEMPLATE_ENV="$SCRIPT_DIR/.env.example"

log() { printf '[setup] %s\n' "$*"; }
die() { printf '[setup] ERROR: %s\n' "$*" >&2; exit 1; }

if [[ ! -f "$ENV_FILE" ]]; then
  [[ -f "$TEMPLATE_ENV" ]] || die "ไม่พบ $TEMPLATE_ENV"
  cp "$TEMPLATE_ENV" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  die "สร้าง $ENV_FILE จากตัวอย่างแล้ว กรุณาแก้ placeholder/Secret ให้ครบ จากนั้นรัน setup.sh อีกครั้ง"
fi
[[ ! -L "$ENV_FILE" ]] || die "ไม่ยอมอ่านไฟล์ ENV ที่เป็น symlink"
chmod 600 "$ENV_FILE"
# shellcheck disable=SC1090
# Read config as shell variables; do not export every secret to every child process.
source "$ENV_FILE"

: "${STORAGE_PATH:=$AICC_LOCAL_ROOT}"
: "${HF_HOME:=$STORAGE_PATH/.cache/huggingface}"
: "${COMFYUI_PATH:=$STORAGE_PATH/ComfyUI}"
: "${COMFYUI_OUTPUT_DIR:=$COMFYUI_PATH/output}"
COMFYUI_REF=v0.49.3
COMFYUI_SHA=a75193d3fb7218b5bc53d8be6f2542a6cbcc5def
: "${GPU_INDEX:=0}"
if [[ "${AICC_PROFILE:-}" == duo ]]; then GPU_INDEX=0; fi
: "${PYTHON_BIN:=python3}"

require_cmd() { command -v "$1" >/dev/null 2>&1 || die "ต้องมีคำสั่ง $1 ใน RunPod image"; }
for cmd in git curl nvidia-smi mountpoint df realpath; do require_cmd "$cmd"; done

[[ "$STORAGE_PATH" == "$AICC_LOCAL_ROOT" && -w "$STORAGE_PATH" ]] || die "runtime ต้องอยู่บนดิสก์ใน Pod"

assert_workspace_path() {
  local label="$1" path="$2" resolved
  resolved="$(realpath -m -- "$path")"
  case "$resolved" in
    "$STORAGE_PATH"|"$STORAGE_PATH"/*) ;;
    *) die "$label ต้องอยู่ใต้ $STORAGE_PATH เท่านั้น: $resolved" ;;
  esac
}
assert_workspace_path PROJECT_SCRIPT_DIR "$SCRIPT_DIR"
assert_workspace_path HF_HOME "$HF_HOME"
assert_workspace_path COMFYUI_PATH "$COMFYUI_PATH"
assert_workspace_path COMFYUI_OUTPUT_DIR "$COMFYUI_OUTPUT_DIR"
assert_workspace_path VENV_DIR "$STORAGE_PATH/venvs"
assert_workspace_path LOG_DIR "$STORAGE_PATH/logs"
assert_workspace_path PID_DIR "$STORAGE_PATH/runpod/pids"

verify_media_store image
require_cmd "$PYTHON_BIN"
export HF_HOME XDG_CACHE_HOME="$STORAGE_PATH/.cache" PIP_CACHE_DIR="$STORAGE_PATH/.cache/pip"
export PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_INPUT=1 GIT_TERMINAL_PROMPT=0
"$PYTHON_BIN" -c 'import sys; assert (3, 11) <= sys.version_info[:2] <= (3, 12)' || die "ต้องใช้ Python 3.11–3.12"
base="$("$PYTHON_BIN" -c 'import sys, torch; print(sys.version, sys.prefix, torch.__version__, torch.version.cuda)')" ||
  die "ใช้ RunPod PyTorch template ที่ติดตั้ง CUDA และ torchvision แล้ว"
source "$SCRIPT_DIR/venv-path.sh" prepare
log "Python environments: $VENV_DIR"
mkdir -p "$VENV_DIR" "$STORAGE_PATH/logs" "$STORAGE_PATH/runpod/pids" "$HF_HOME"
remote=https://github.com/Comfy-Org/ComfyUI.git
source "$SCRIPT_DIR/runtime-cache.sh"
if [[ ! -d "$COMFYUI_PATH/.git" ]]; then runtime_restore comfy-code "$COMFYUI_PATH" "$COMFYUI_SHA" checkout "$PYTHON_BIN" || true; fi
if [[ ! -d "$COMFYUI_PATH/.git" ]]; then
  # Stage the clone so an interrupted fetch can never leave a half-installed tree.
  tmp="$(mktemp -d "$STORAGE_PATH/runpod/.comfy.XXXXXXXX")"
  git clone --depth 1 --branch "$COMFYUI_REF" "$remote" "$tmp"
  [[ "$(git -C "$tmp" rev-parse HEAD)" == "$COMFYUI_SHA" ]] || die "ComfyUI tag ไม่ตรงกับ SHA"
  if [[ -d "$COMFYUI_PATH" ]]; then
    # An existing models/output directory without a Git checkout is supported.
    [[ ! -e "$COMFYUI_PATH/main.py" ]] || die "พบ ComfyUI ที่ไม่ได้ติดตั้งผ่าน Git จึงไม่เขียนทับ"
    cp -an "$tmp/." "$COMFYUI_PATH/"
    # Only the fresh staging tree, never the operator's existing files.
    "$PYTHON_BIN" -c 'import shutil,sys;shutil.rmtree(sys.argv[1])' "$tmp"
  else
    mv -T "$tmp" "$COMFYUI_PATH"
  fi
fi
git -C "$COMFYUI_PATH" diff --quiet HEAD || die "พบการปรับ ComfyUI เอง จึงไม่เขียนทับ"
if [[ "$(git -C "$COMFYUI_PATH" rev-parse HEAD)" != "$COMFYUI_SHA" ]]; then
  git -C "$COMFYUI_PATH" fetch --depth 1 "$remote" "refs/tags/$COMFYUI_REF"
  [[ "$(git -C "$COMFYUI_PATH" rev-parse FETCH_HEAD)" == "$COMFYUI_SHA" ]] || die "ComfyUI tag ไม่ตรงกับ SHA"
  git -C "$COMFYUI_PATH" checkout --detach "$COMFYUI_SHA"
fi
runtime_save comfy-code "$COMFYUI_PATH" "$COMFYUI_SHA" checkout "$PYTHON_BIN"
printf '%s\n' "$COMFYUI_SHA" > "$STORAGE_PATH/runpod/comfyui-commit.txt"
mkdir -p "$COMFYUI_OUTPUT_DIR" "$COMFYUI_PATH/models/checkpoints"

source "$SCRIPT_DIR/create-venv.sh"
install_env() {
  local name="$1" req="$2" venv="$VENV_DIR/$1" stamp lib
  local args=()
  stamp="$( { printf '%s' "$base"; cat "$req"; } | sha256sum )"
  local recipe="$stamp-$(sha256sum "$SCRIPT_DIR/install_packages.py" "$SCRIPT_DIR/create-venv.sh" | sha256sum)"
  if [[ ! -e "$venv" ]]; then runtime_restore "$name-env" "$venv" "$recipe" tree "$PYTHON_BIN" || true; fi
  if [[ -x "$venv/bin/python" && -f "$venv/.installed" && "$(<"$venv/.installed")" == "$stamp" ]] &&
     "$venv/bin/python" -m pip check > "$STORAGE_PATH/logs/$name-pip-check.log" 2>&1; then
    log "$name ใช้ dependencies เดิม"
    runtime_save "$name-env" "$venv" "$recipe" tree "$PYTHON_BIN"
    return
  fi
  log "ติดตั้ง dependencies ของ $name"
  if [[ "$name" == comfyui ]]; then args+=(--system-site-packages); fi
  create_local_venv "$PYTHON_BIN" "$venv" "${args[@]}"
  if [[ "$name" == comfyui ]]; then
    # A RunPod template may itself put torch in a virtualenv.
    lib="$("$venv/bin/python" -c 'import sysconfig;print(sysconfig.get_path("purelib"))')"
    "$PYTHON_BIN" -c 'import sysconfig;print(sysconfig.get_path("purelib"))' > "$lib/runpod-base.pth"
    "$venv/bin/python" -c 'import torch, torchvision' || die "PyTorch/torchvision ของ template ไม่เข้ากัน"
  fi
  "$PYTHON_BIN" "$SCRIPT_DIR/install_packages.py" "$name" "$venv/bin/python" "$req"
  "$venv/bin/python" -m pip check
  printf '%s\n' "$stamp" > "$venv/.installed"
  runtime_save "$name-env" "$venv" "$recipe" tree "$PYTHON_BIN"
}
install_env comfyui "$COMFYUI_PATH/requirements.txt"
install_env bridge "$SCRIPT_DIR/bridge/requirements.txt"
# Probe the CLI of the installed revision now. start.sh chooses flags from this
# revision again at every actual launch, so updating ComfyUI cannot leave stale flags.
GPU_INDEX="$GPU_INDEX" PYTHONPATH="$SCRIPT_DIR/bridge" "$BRIDGE_VENV/bin/python" - "$COMFY_VENV/bin/python" "$COMFYUI_PATH" <<'PY'
import sys
from pathlib import Path
from resource_manager import probe_comfy_flags, probe_torch
flags = probe_comfy_flags(sys.argv[1], Path(sys.argv[2]))
import os
probe = probe_torch(sys.argv[1], os.environ.get("GPU_INDEX", "0"))
if not probe.get("cudaKernelReady") or not probe.get("fp8StorageAvailable"):
    raise SystemExit("ComfyUI PyTorch ไม่รองรับ CUDA kernel หรือ FP8 ของ GPU นี้")
print(f"ComfyUI launch parser ready ({len(flags)} supported flags); memory mode defaults to Auto")
PY
