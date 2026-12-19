#!/usr/bin/env bash
# Update only the Bridge Python dependencies and service; leave ComfyUI/GPU models running.
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
STORAGE_PATH=/workspace
BRIDGE_VENV="$STORAGE_PATH/venvs/bridge"
BRIDGE_PY="$BRIDGE_VENV/bin/python"
STOPPED=0

log() { printf '[update-bridge] %s\n' "$*"; }
die() { printf '[update-bridge] ERROR: %s\n' "$*" >&2; exit 1; }
restart_bridge() {
  if (( STOPPED )); then
    log "พยายามเริ่ม Bridge กลับ; ComfyUI ไม่ถูกหยุด"
    "$SCRIPT_DIR/start.sh" image || true
  fi
}
trap restart_bridge ERR

[[ -d /workspace && -w /workspace ]] || die "ไม่พบ Network Volume /workspace ที่เขียนได้"
mountpoint -q /workspace || die "/workspace ไม่ใช่ mount point; หยุดเพื่อไม่ให้แก้ container disk ชั่วคราว"
[[ -x "$BRIDGE_PY" ]] || die "ไม่พบ Bridge venv; รัน setup.sh ครั้งแรกก่อน"
[[ -f "$SCRIPT_DIR/bridge/requirements.txt" && -f "$SCRIPT_DIR/bridge/main.py" ]] || die "ไม่พบ source ของ Bridge"
if [[ ! -f "$SCRIPT_DIR/.env" && -z "${IMAGE_API_KEY:-}" ]]; then
  die "ไม่มี IMAGE_API_KEY สำหรับเริ่ม Bridge — ตั้ง IMAGE_API_KEY ใน Environment Variables ของ RunPod (ตัวแปร AWS ไม่ส่งมาที่ Pod) หรือใช้ runpod/.env"
fi
PYTHON_VERSION_TEXT="$("$BRIDGE_PY" --version 2>&1)"
[[ "$PYTHON_VERSION_TEXT" =~ ^Python\ 3\.1[12]\. ]] || die "ตัวตรวจภาพต้องใช้ Bridge Python 3.11–3.12; พบ $PYTHON_VERSION_TEXT"

log "หยุดเฉพาะ Bridge; ComfyUI และโมเดลภาพยังทำงานต่อ"
"$SCRIPT_DIR/stop.sh" bridge
STOPPED=1
"$BRIDGE_PY" -m pip install -r "$SCRIPT_DIR/bridge/requirements.txt"
"$SCRIPT_DIR/start.sh" image
STOPPED=0
trap - ERR
log "อัปเดต Bridge เสร็จ; ตรวจ GET /health, GET /v1/capabilities (Bearer key) และ POST /v1/moderation ก่อนเปิด Public Studio"
log "คง Async job records/results และโมเดลเดิมไว้; งาน sampling ที่ถูกตัดไม่สามารถ resume จาก step เดิม"
