#!/usr/bin/env bash
# One-time RunPod setup. Installs into the persistent /workspace Network Volume.
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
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

: "${STORAGE_PATH:=/workspace}"
: "${HF_HOME:=$STORAGE_PATH/.cache/huggingface}"
: "${COMFYUI_PATH:=$STORAGE_PATH/ComfyUI}"
: "${COMFYUI_OUTPUT_DIR:=$COMFYUI_PATH/output}"
: "${COMFYUI_REF:=master}"
: "${GPU_INDEX:=0}"
: "${PYTHON_BIN:=python3.11}"

require_cmd() { command -v "$1" >/dev/null 2>&1 || die "ต้องมีคำสั่ง $1 ใน RunPod image"; }
for cmd in git curl nvidia-smi mountpoint df realpath; do require_cmd "$cmd"; done

[[ "$STORAGE_PATH" == "/workspace" ]] || die "STORAGE_PATH ต้องเป็น /workspace ตามการ mount ของ RunPod Network Volume"
[[ -d /workspace ]] || die "ไม่พบ /workspace; เลือก Network Volume ตอนสร้าง Pod ก่อน"
mountpoint -q /workspace || die "/workspace ยังไม่ใช่ mount point — หยุดเพื่อไม่ให้ดาวน์โหลดโมเดลลง container disk ชั่วคราว"
[[ -w /workspace ]] || die "/workspace เขียนไม่ได้"

assert_workspace_path() {
  local label="$1" path="$2" resolved
  resolved="$(realpath -m -- "$path")"
  case "$resolved" in
    /workspace|/workspace/*) ;;
    *) die "$label ต้องอยู่ใต้ /workspace เท่านั้น: $resolved" ;;
  esac
}
assert_workspace_path PROJECT_SCRIPT_DIR "$SCRIPT_DIR"
assert_workspace_path HF_HOME "$HF_HOME"
assert_workspace_path COMFYUI_PATH "$COMFYUI_PATH"
assert_workspace_path COMFYUI_OUTPUT_DIR "$COMFYUI_OUTPUT_DIR"
assert_workspace_path VENV_DIR "$STORAGE_PATH/venvs"
assert_workspace_path LOG_DIR "$STORAGE_PATH/logs"
assert_workspace_path PID_DIR "$STORAGE_PATH/runpod/pids"

require_cmd "$PYTHON_BIN"
PYTHON_VERSION_TEXT="$("$PYTHON_BIN" --version 2>&1)"
[[ "$PYTHON_VERSION_TEXT" == "Python 3.11."* ]] || die "ใช้ RunPod template ที่มี Python 3.11 ตาม MODEL_SOURCES.md; พบ $PYTHON_VERSION_TEXT"

GPU_ROW="$(nvidia-smi -i "$GPU_INDEX" --query-gpu=memory.total,memory.free --format=csv,noheader,nounits 2>/dev/null | head -n 1)"
[[ -n "$GPU_ROW" ]] || die "อ่าน GPU $GPU_INDEX ไม่ได้จาก nvidia-smi"
log "GPU $GPU_INDEX memory (MiB total,free): $GPU_ROW"
log "Storage: $(df -hP /workspace | tail -n 1)"

# RunPod's verified PyTorch image should already provide CUDA-enabled torch.
if ! CUDA_VISIBLE_DEVICES="$GPU_INDEX" "$PYTHON_BIN" - <<'PY'
import sys
try:
    import torch
except Exception as exc:
    print(f"ไม่พบ PyTorch ใน base image: {type(exc).__name__}", file=sys.stderr)
    raise SystemExit(1)
if not torch.cuda.is_available():
    print("PyTorch มองไม่เห็น CUDA GPU", file=sys.stderr)
    raise SystemExit(1)
print(f"Base PyTorch {torch.__version__}; CUDA {torch.version.cuda}; GPU {torch.cuda.get_device_name(0)}")
PY
then
  die "base image ไม่พร้อมใช้งาน CUDA/PyTorch — ใช้ template ที่ระบุใน MODEL_SOURCES.md"
fi

mkdir -p "$STORAGE_PATH/venvs" "$STORAGE_PATH/logs" "$STORAGE_PATH/runpod/pids" \
  "$STORAGE_PATH/models" "$HF_HOME"

if [[ "${SKIP_IMAGE_STACK:-0}" != "1" ]]; then
# Image stack: keep ComfyUI on the PyTorch shipped by the verified RunPod image.
COMFY_VENV="$STORAGE_PATH/venvs/comfyui"
if [[ ! -x "$COMFY_VENV/bin/python" ]]; then
  "$PYTHON_BIN" -m venv --system-site-packages "$COMFY_VENV"
fi

if [[ ! -d "$COMFYUI_PATH/.git" ]]; then
  [[ ! -e "$COMFYUI_PATH" || -z "$(find "$COMFYUI_PATH" -mindepth 1 -maxdepth 1 -print -quit)" ]] \
    || die "COMFYUI_PATH มีไฟล์อยู่แต่ไม่ใช่ Git checkout; ตรวจ path ก่อนลบ/ย้ายด้วยตนเอง"
  rmdir "$COMFYUI_PATH" 2>/dev/null || true
  git clone --depth 1 --branch "$COMFYUI_REF" https://github.com/Comfy-Org/ComfyUI.git "$COMFYUI_PATH"
else
  log "พบ ComfyUI checkout เดิม — ไม่ clone/เปลี่ยน revision ซ้ำ"
fi
git -C "$COMFYUI_PATH" rev-parse HEAD > "$STORAGE_PATH/runpod/comfyui-commit.txt"
[[ -f "$COMFYUI_PATH/requirements.txt" && -f "$COMFYUI_PATH/main.py" ]] || die "ComfyUI checkout ไม่สมบูรณ์"
mkdir -p "$COMFYUI_OUTPUT_DIR" "$COMFYUI_PATH/models/checkpoints"
"$COMFY_VENV/bin/python" -m pip install --upgrade pip
"$COMFY_VENV/bin/python" -m pip install -r "$COMFYUI_PATH/requirements.txt"

# Bridge gets its own clean environment so it cannot change ComfyUI's torch stack.
BRIDGE_VENV="$STORAGE_PATH/venvs/bridge"
if [[ ! -x "$BRIDGE_VENV/bin/python" ]]; then
  "$PYTHON_BIN" -m venv "$BRIDGE_VENV"
fi
"$BRIDGE_VENV/bin/python" -m pip install --upgrade pip
"$BRIDGE_VENV/bin/python" -m pip install -r "$SCRIPT_DIR/bridge/requirements.txt"

fi # SKIP_IMAGE_STACK

# Dedicated tools env for the documented `hf download` command.
TOOLS_VENV="$STORAGE_PATH/venvs/hf-tools"
if [[ ! -x "$TOOLS_VENV/bin/python" ]]; then
  "$PYTHON_BIN" -m venv "$TOOLS_VENV"
fi
"$TOOLS_VENV/bin/python" -m pip install --upgrade pip
"$TOOLS_VENV/bin/python" -m pip install -r "$SCRIPT_DIR/requirements.txt"
"$TOOLS_VENV/bin/hf" download --help >/dev/null

if [[ "${SKIP_IMAGE_STACK:-0}" != "1" ]]; then
# Copy the fail-closed config once; never overwrite an operator's existing runtime config.
MODEL_CONFIG="$SCRIPT_DIR/bridge/config/models.json"
if [[ ! -e "$MODEL_CONFIG" ]]; then
  cp "$SCRIPT_DIR/bridge/config/models.example.json" "$MODEL_CONFIG"
  chmod 640 "$MODEL_CONFIG"
  log "สร้าง config/models.json จากตัวอย่าง fail-closed (ไม่มี image model เปิดใช้)"
else
  log "คง config/models.json เดิมไว้ ไม่เขียนทับ"
fi
"$PYTHON_BIN" -m json.tool "$MODEL_CONFIG" >/dev/null || die "config/models.json ไม่ใช่ JSON ที่ถูกต้อง"
# Probe the CLI of the installed revision now. start.sh chooses flags from this
# revision again at every actual launch, so updating ComfyUI cannot leave stale flags.
PYTHONPATH="$SCRIPT_DIR/bridge" "$BRIDGE_VENV/bin/python" - "$COMFY_VENV/bin/python" "$COMFYUI_PATH" <<'PY'
import sys
from pathlib import Path
from resource_manager import probe_comfy_flags
flags = probe_comfy_flags(sys.argv[1], Path(sys.argv[2]))
print(f"ComfyUI launch parser ready ({len(flags)} supported flags); memory mode defaults to Auto")
PY

fi # SKIP_IMAGE_STACK (models.json)

log "Setup เสร็จ: ComfyUI + Bridge + hf CLI"
log "งาน/ผลภาพ Async จะเก็บบน Network Volume; คอมพิวเตอร์ส่วนตัวใช้ local-worker ไม่ต้องสร้าง /workspace"
log "ยังไม่ยืนยันการทำงานกับ GPU จริงหรือ RunPod HTTP Proxy จากสภาพแวดล้อมนี้"
