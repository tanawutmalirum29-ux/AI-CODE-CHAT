#!/usr/bin/env bash
# Update only the Bridge Python dependencies and service; leave ComfyUI/GPU models running.
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
source "$SCRIPT_DIR/local-root.sh"
source "$SCRIPT_DIR/model-env.sh"
STORAGE_PATH="$AICC_LOCAL_ROOT"
source "$SCRIPT_DIR/venv-path.sh" use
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

[[ "$STORAGE_PATH" == "$AICC_LOCAL_ROOT" && -w "$STORAGE_PATH" ]] || die "runtime ต้องอยู่บนดิสก์ใน Pod"
[[ -x "$BRIDGE_PY" ]] || die "ไม่พบ Bridge venv; รัน setup.sh ครั้งแรกก่อน"
[[ -f "$SCRIPT_DIR/bridge/requirements.txt" && -f "$SCRIPT_DIR/bridge/main.py" ]] || die "ไม่พบ source ของ Bridge"
if [[ ! -f "$SCRIPT_DIR/.env" && -z "${IMAGE_API_KEY:-}" ]]; then
  die "ไม่มี IMAGE_API_KEY สำหรับเริ่ม Bridge — ตั้ง IMAGE_API_KEY ใน Environment Variables ของ RunPod (ตัวแปร AWS ไม่ส่งมาที่ Pod) หรือใช้ runpod/.env"
fi
PYTHON_VERSION_TEXT="$("$BRIDGE_PY" --version 2>&1)"
[[ "$PYTHON_VERSION_TEXT" =~ ^Python\ 3\.1[12]\. ]] || die "ตัวตรวจภาพต้องใช้ Bridge Python 3.11–3.12; พบ $PYTHON_VERSION_TEXT"

verify_media_store image
export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/install.json" AICC_PROFILE=image
log "หยุดเฉพาะ Bridge; ComfyUI และโมเดลภาพยังทำงานต่อ"
"$SCRIPT_DIR/stop.sh" bridge
STOPPED=1
python3 "$SCRIPT_DIR/install_packages.py" bridge "$BRIDGE_PY" "$SCRIPT_DIR/bridge/requirements.txt"
"$SCRIPT_DIR/start.sh" image
STOPPED=0
trap - ERR
log "อัปเดต Bridge เสร็จ; ตรวจ GET /health, GET /v1/capabilities (Bearer key) และ POST /v1/moderation ก่อนเปิด Public Studio"
log "คง Async job records/results และโมเดลเดิมไว้; งาน sampling ที่ถูกตัดไม่สามารถ resume จาก step เดิม"
