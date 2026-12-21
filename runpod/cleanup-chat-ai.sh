#!/usr/bin/env bash
# Remove only the retired RunPod Qwen chat model and its chat-only gateway files.
# Preserve ComfyUI, image models, the Network Volume, and other Ollama models.
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"
# Legacy cleanup targets only a confirmed Network Volume. Never run it on object storage.
[[ -n "${RUNPOD_VOLUME_ID:-}" && "$SCRIPT_DIR" == /workspace/* ]] ||
  { echo "ใช้เฉพาะ Network Volume เดิมที่ /workspace" >&2; exit 1; }
STORAGE_PATH="/workspace"
OLLAMA_HOST="127.0.0.1:11435"
OLLAMA_URL="http://$OLLAMA_HOST"
OLLAMA_MODELS="/workspace/models/ollama"
LOG_DIR="/workspace/logs"
PID_DIR="/workspace/runpod/pids"
TEMP_PID_FILE="$PID_DIR/ollama-cleanup.pid"
TEMP_PID=""

log() { printf '[cleanup-chat] %s\n' "$*"; }
die() { printf '[cleanup-chat] ERROR: %s\n' "$*" >&2; exit 1; }

[[ -f "$ENV_FILE" && ! -L "$ENV_FILE" ]] || die "ไม่พบ runpod/.env; ไม่มีการเปลี่ยนแปลง"
chmod 600 "$ENV_FILE"
# shellcheck disable=SC1090
source "$ENV_FILE"
STORAGE_PATH="/workspace"
OLLAMA_HOST="127.0.0.1:11435"
OLLAMA_URL="http://$OLLAMA_HOST"
OLLAMA_MODELS="/workspace/models/ollama"
LOG_DIR="/workspace/logs"
PID_DIR="/workspace/runpod/pids"
TEMP_PID_FILE="$PID_DIR/ollama-cleanup.pid"
[[ -d "$STORAGE_PATH" && -w "$STORAGE_PATH" ]] || die "ไม่พบ Network Volume /workspace"
mountpoint -q "$STORAGE_PATH" || die "/workspace ไม่ใช่ mount point; ไม่มีการเปลี่ยนแปลง"
command -v ollama >/dev/null 2>&1 || die "ไม่พบ Ollama CLI จึงลบโมเดลอย่างปลอดภัยไม่ได้"
python3 - "$SCRIPT_DIR" "$OLLAMA_MODELS" "$LOG_DIR" "$PID_DIR" <<'PY'
from pathlib import Path
import sys
for raw in sys.argv[1:]:
    path = Path(raw).resolve()
    if not path.is_relative_to(Path("/workspace")):
        raise SystemExit("พบพาธที่ชี้ออกนอก /workspace; ยกเลิกก่อนลบ")
PY

cat <<'TXT'
การล้างแบบเจาะจงนี้จะ:
- หยุดบริการที่ชุดนี้จัดการชั่วคราว แล้วเปิด ComfyUI/Bridge โหมดภาพกลับมา
- ลบเฉพาะ ai-code-chat-fiction และ huihui_ai/qwen2.5-vl-abliterated:32b-instruct-q4_K_M จาก Ollama
- ลบสคริปต์/ไฟล์ตั้งค่าเฉพาะ Chat และ log ของ Ollama
- ถอน Ollama runtime เฉพาะตำแหน่งมาตรฐาน เมื่อไม่เหลือโมเดลหรือ process อื่น
- เก็บโมเดลภาพ, ComfyUI, /workspace, คีย์ RunPod และ Ollama models อื่นไว้

อย่ารันระหว่างมีงานสร้างภาพหรือ Chat ค้างอยู่
TXT
answer=""
read -r -p 'หากยืนยัน ให้พิมพ์ REMOVE_QWEN_CHAT: ' answer || true
[[ "$answer" == "REMOVE_QWEN_CHAT" ]] || die "ยกเลิกแล้ว; ไม่มีการลบข้อมูล"

mkdir -p "$PID_DIR" "$LOG_DIR"
chmod 700 "$PID_DIR"
log "หยุดบริการที่จัดการอยู่ แล้วเริ่มโหมดภาพก่อนลบ Chat"
bash "$SCRIPT_DIR/stop.sh"
bash "$SCRIPT_DIR/start.sh" image

if curl -fsS --max-time 1 "$OLLAMA_URL/api/tags" >/dev/null 2>&1; then
  die "พอร์ต Ollama $OLLAMA_HOST ยังมีบริการที่ไม่ได้หยุดโดยชุดนี้; ไม่แตะ model store"
fi

process_matches_ollama() {
  local pid="$1" cmdline
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  [[ "$cmdline" == *"ollama serve"* ]]
}

stop_temporary_ollama() {
  if [[ -n "$TEMP_PID" ]] && kill -0 "$TEMP_PID" 2>/dev/null && process_matches_ollama "$TEMP_PID"; then
    kill -TERM "$TEMP_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$TEMP_PID" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$TEMP_PID" 2>/dev/null && process_matches_ollama "$TEMP_PID"; then
      kill -KILL "$TEMP_PID" 2>/dev/null || true
    fi
  fi
  rm -f -- "$TEMP_PID_FILE"
}
cleanup() {
  local status=$?
  stop_temporary_ollama
  if (( status != 0 )); then
    log "หยุด Ollama ชั่วคราวแล้ว; ตรวจผลและ log ก่อนลองใหม่"
  fi
}

log "เริ่ม Ollama ชั่วคราวเพื่อใช้คำสั่งลบแท็กที่ระบุเท่านั้น"
OLLAMA_HOST="$OLLAMA_HOST" OLLAMA_MODELS="$OLLAMA_MODELS" \
  nohup ollama serve >> "$LOG_DIR/ollama-cleanup.log" 2>&1 < /dev/null &
TEMP_PID=$!
printf '%s\n' "$TEMP_PID" > "$TEMP_PID_FILE"
chmod 600 "$TEMP_PID_FILE"
trap cleanup EXIT

ready=0
for _ in $(seq 1 40); do
  if ! kill -0 "$TEMP_PID" 2>/dev/null; then
    die "Ollama ชั่วคราวหยุดก่อนพร้อม; ตรวจ /workspace/logs/ollama-cleanup.log"
  fi
  if curl -fsS --max-time 2 "$OLLAMA_URL/api/tags" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
(( ready )) || die "Ollama ไม่พร้อม; ตรวจ /workspace/logs/ollama-cleanup.log"

targets="$(curl -fsS --max-time 5 "$OLLAMA_URL/api/tags" | python3 -c '
import json,sys
known = {
    "ai-code-chat-fiction",
    "ai-code-chat-fiction:latest",
    "huihui_ai/qwen2.5-vl-abliterated:32b-instruct-q4_K_M",
    "huihui_ai/qwen2.5-vl-abliterated:32b-instruct-q4_K_M:latest",
}
data=json.load(sys.stdin)
for item in data.get("models", []):
    if isinstance(item, dict):
        name=str(item.get("name") or item.get("model") or "")
        if name in known:
            print(name)
')"

while IFS= read -r model; do
  [[ -n "$model" ]] || continue
  log "ลบ Ollama model tag: $model"
  OLLAMA_HOST="$OLLAMA_HOST" OLLAMA_MODELS="$OLLAMA_MODELS" ollama rm "$model"
done <<< "$targets"

readarray -t model_counts < <(curl -fsS --max-time 5 "$OLLAMA_URL/api/tags" | python3 -c '
import json,sys
known = {
    "ai-code-chat-fiction",
    "ai-code-chat-fiction:latest",
    "huihui_ai/qwen2.5-vl-abliterated:32b-instruct-q4_K_M",
    "huihui_ai/qwen2.5-vl-abliterated:32b-instruct-q4_K_M:latest",
}
data=json.load(sys.stdin)
print(sum(1 for item in data.get("models", []) if isinstance(item, dict)
          and str(item.get("name") or item.get("model") or "") in known))
print(len(data.get("models", [])))
')
remaining="${model_counts[0]:-unknown}"
other_models="${model_counts[1]:-unknown}"
[[ "$remaining" == "0" ]] || die "ยังพบแท็ก Qwen Chat ใน Ollama; ไม่ลบไฟล์อื่น"

stop_temporary_ollama
TEMP_PID=""
trap - EXIT

for file in \
  "$SCRIPT_DIR/Modelfile.chat-th" \
  "$SCRIPT_DIR/chat_quickstart.sh" \
  "$SCRIPT_DIR/start-chat-web.sh" \
  "$SCRIPT_DIR/switch-mode.sh" \
  "$SCRIPT_DIR/CHAT_MODEL_GUIDE_TH.md" \
  "$SCRIPT_DIR/bridge/chat_proxy.py" \
  "$SCRIPT_DIR/bridge/test/test_chat_proxy.py" \
  "$SCRIPT_DIR/test_chat_model_setup.py" \
  "$SCRIPT_DIR/test_chat_web_gateway.py"; do
  rm -f -- "$file"
done
rm -f -- "$LOG_DIR/ollama-chat.log" "$LOG_DIR/ollama-cleanup.log" "$TEMP_PID_FILE"
rmdir -- "$OLLAMA_MODELS" 2>/dev/null || true
if [[ "$other_models" == "0" ]]; then
  # Remove only the standard official installer locations. Do not follow a
  # symlink or remove package-managed files / shared system dependencies.
  python3 - <<'PY'
from pathlib import Path
import os
import shutil

binary = Path("/usr/local/bin/ollama")
library = Path("/usr/local/lib/ollama")
live_ollama = False
for proc in Path("/proc").glob("[0-9]*"):
    try:
        if (proc / "comm").read_text().strip().startswith("ollama"):
            live_ollama = True
    except (FileNotFoundError, PermissionError, ProcessLookupError):
        pass
other_store = any(path.exists() and any(path.rglob("*")) for path in (
    Path("/root/.ollama/models/manifests"),
    Path("/usr/share/ollama/.ollama/models/manifests"),
    Path("/home/ollama/.ollama/models/manifests"),
))
if other_store:
    print("[cleanup-chat] พบคลังโมเดล Ollama นอก /workspace; เก็บ runtime ไว้")
elif live_ollama:
    print("[cleanup-chat] ยังมี Ollama process อื่น; เก็บ runtime ไว้และไม่แตะ process นั้น")
elif os.geteuid() != 0:
    print("[cleanup-chat] ไม่มีสิทธิ์ root; ลบโมเดลแล้ว แต่เก็บ Ollama runtime ไว้")
elif binary.is_file() and not binary.is_symlink() and library.is_dir() and not library.is_symlink():
    if binary.parent.resolve() == Path("/usr/local/bin") and library.parent.resolve() == Path("/usr/local/lib"):
        shutil.rmtree(library)
        binary.unlink()
        print("[cleanup-chat] ไม่เหลือ Ollama model; ถอน runtime ใน /usr/local แล้ว")
else:
    print("[cleanup-chat] ตำแหน่งติดตั้ง Ollama ไม่ตรงมาตรฐาน; เก็บ runtime ไว้เพื่อความปลอดภัย")
PY
else
  log "ยังมี Ollama models อื่น; เก็บ runtime ไว้และไม่ลบโมเดลเหล่านั้น"
fi
log "ลบ Chat/Ollama Qwen เสร็จแล้ว; ComfyUI/Bridge โหมดภาพยังทำงานและโมเดลภาพยังอยู่"
