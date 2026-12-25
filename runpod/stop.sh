#!/usr/bin/env bash
# Gracefully stop only services started by this project's start.sh. Never delete models.
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
source "$SCRIPT_DIR/local-root.sh"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"
TARGET="${1:-all}"
case "$TARGET" in all|bridge|image|coder) ;; *) printf '[stop] ใช้: stop.sh [all|bridge|image|coder]\n' >&2; exit 2 ;; esac

log() { printf '[stop] %s\n' "$*"; }
if [[ -f "$ENV_FILE" && ! -L "$ENV_FILE" ]]; then
  chmod 600 "$ENV_FILE"
  # shellcheck disable=SC1090
  # Read config as shell variables; do not export every secret to every child process.
  source "$ENV_FILE"
else
  [[ ! -e "$ENV_FILE" && ! -L "$ENV_FILE" ]] || {
    printf '[stop] ERROR: ไฟล์ ENV ไม่ปลอดภัย\n' >&2
    exit 1
  }
  log "ไม่พบ runpod/.env — ใช้ค่าเริ่มต้นและ Environment Variables ของ RunPod"
fi
: "${STORAGE_PATH:=$AICC_LOCAL_ROOT}"
PID_DIR="$STORAGE_PATH/runpod/pids"

matches_expected() {
  local name="$1" pid="$2" cmdline
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$name" in
    coder-gateway) [[ "$cmdline" == *"$SCRIPT_DIR/coder_gateway.py"* ]] ;;
    coder-worker) [[ "$cmdline" == *"$SCRIPT_DIR/coder/worker.py"* ]] ;;
    coder-model) [[ "$cmdline" == "$AICC_LOCAL_ROOT"/coder/build-*/bin/llama-server\ * ]] ;;
    qwen4-model) [[ "$cmdline" == "$AICC_LOCAL_ROOT"/runpod/qwen4-prompt/build-*/bin/llama-server\ * ]] ;;
    comfyui) [[ "$cmdline" == *"/ComfyUI/main.py"* ]] ;;
    bridge) [[ "$cmdline" == *"/runpod/bridge/main.py"* ]] ;;
    ollama-chat) [[ "$cmdline" == *"ollama serve"* ]] ;;
    *) return 1 ;;
  esac
}

process_gone_or_zombie() {
  local pid="$1" stat rest state
  [[ -r "/proc/$pid/stat" ]] || return 0
  stat="$(cat "/proc/$pid/stat" 2>/dev/null || true)"
  [[ -n "$stat" ]] || return 0
  rest="${stat##*) }"
  state="${rest%% *}"
  [[ "$state" == "Z" ]]
}

stop_one() {
  local name="$1" file pid i
  file="$PID_DIR/$name.pid"
  [[ -f "$file" ]] || { log "$name: ไม่มี PID file (ข้าม)"; return 0; }
  read -r pid < "$file" || true
  if [[ ! "$pid" =~ ^[0-9]+$ ]]; then
    log "$name: PID file ไม่ถูกต้อง; ลบเฉพาะ PID file"
    rm -f -- "$file"
    return 0
  fi
  if ! kill -0 "$pid" 2>/dev/null || process_gone_or_zombie "$pid"; then
    log "$name: process ไม่อยู่แล้ว"
    rm -f -- "$file"
    return 0
  fi
  if ! matches_expected "$name" "$pid"; then
    log "$name: PID $pid ไม่ตรงกับ process ที่คาดไว้ — ไม่ kill process อื่น; ล้าง PID file เก่า"
    rm -f -- "$file"
    return 0
  fi
  log "ส่ง SIGTERM ให้ $name (PID $pid)"
  kill -TERM "$pid" 2>/dev/null || true
  for ((i=0; i<30; i++)); do
    if ! kill -0 "$pid" 2>/dev/null || process_gone_or_zombie "$pid"; then
      log "$name ปิดอย่างสุภาพแล้ว"
      rm -f -- "$file"
      return 0
    fi
    if ! matches_expected "$name" "$pid"; then
      log "$name: PID เปลี่ยนหรือออกจาก process ที่คาดไว้ — ไม่ส่งสัญญาณเพิ่ม; ล้าง PID file เก่า"
      rm -f -- "$file"
      return 0
    fi
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null && ! process_gone_or_zombie "$pid" && matches_expected "$name" "$pid"; then
    log "$name ยังไม่ปิดหลัง 30 วินาที — ส่ง SIGKILL เป็นทางเลือกสุดท้าย"
    kill -KILL "$pid" 2>/dev/null || true
  else
    log "$name: PID ไม่ใช่ process เดิมแล้ว — ไม่ส่ง SIGKILL"
  fi
  rm -f -- "$file"
}

if [[ "$STORAGE_PATH" != $AICC_LOCAL_ROOT ]]; then
  printf '[stop] ERROR: STORAGE_PATH ไม่ใช่โฟลเดอร์ใน Pod; ไม่แตะ PID files\n' >&2
  exit 1
fi
if [[ "$TARGET" == all ]]; then
  python3 "$SCRIPT_DIR/pod_runtime.py" --stop-local
fi
if [[ ! -d "$PID_DIR" ]]; then
  log "ไม่มี PID directory — ไม่มีบริการที่จัดการอยู่"
  exit 0
fi

if [[ "$TARGET" == all || "$TARGET" == coder ]]; then
  stop_one coder-gateway
  stop_one coder-worker
  stop_one coder-model
  if [[ "$TARGET" == all ]]; then stop_one qwen4-model; fi
  if [[ "$TARGET" == coder ]]; then exit 0; fi
fi
if [[ "$TARGET" == "bridge" ]]; then
  stop_one bridge
  log "หยุดเฉพาะ Bridge; ComfyUI และไฟล์โมเดลยังทำงาน/อยู่เหมือนเดิม"
  exit 0
fi

# Stop public APIs and model servers before local backends. Continue through all
# services even if one PID file is stale/mismatched; report a non-zero exit at the end.
STOP_FAILURE=0
stop_one bridge || STOP_FAILURE=1
if [[ "$TARGET" == all ]]; then stop_one ollama-chat || STOP_FAILURE=1; fi
stop_one comfyui || STOP_FAILURE=1
if (( STOP_FAILURE != 0 )); then
  log "มีอย่างน้อยหนึ่งบริการที่ไม่สามารถหยุดได้อย่างปลอดภัย; ตรวจ log และ PID ด้วยตนเอง"
  exit 1
fi
log "หยุดบริการครบแล้ว; ไม่ลบ Ollama models, model cache, ComfyUI, Network Volume, Async job records/results หรือ log files"
