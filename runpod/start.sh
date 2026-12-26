#!/usr/bin/env bash
# Start selected service mode. All PID/log data stay on the Pod disk.
set -Eeuo pipefail
umask 077
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
source "$SCRIPT_DIR/local-root.sh"
source "$SCRIPT_DIR/model-env.sh"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"

log() { printf '[start] %s\n' "$*"; }
die() { printf '[start] ERROR: %s\n' "$*" >&2; exit 1; }

MODE="${1:-all}"
case "$MODE" in all|image|video) ;;
  *) die "รูปแบบ: ./runpod/start.sh [all|image|video] (ทุกโหมดใช้ ComfyUI/Bridge ชุดเดียวและสลับโมเดลอัตโนมัติ)" ;;
esac
if [[ -f "$ENV_FILE" && ! -L "$ENV_FILE" ]]; then
  chmod 600 "$ENV_FILE"
  # shellcheck disable=SC1090
  # Read config as shell variables; do not export every secret to every child process.
  source "$ENV_FILE"
else
  [[ ! -e "$ENV_FILE" && ! -L "$ENV_FILE" ]] || die "ไฟล์ ENV ไม่ปลอดภัย"
  log "ไม่พบ runpod/.env — ใช้ Environment Variables ของ RunPod แทน"
fi

: "${STORAGE_PATH:=$AICC_LOCAL_ROOT}"
: "${HF_HOME:=$STORAGE_PATH/.cache/huggingface}"
: "${COMFYUI_PATH:=$STORAGE_PATH/ComfyUI}"
: "${COMFYUI_OUTPUT_DIR:=$COMFYUI_PATH/output}"
: "${COMFYUI_TEMP_DIR:=$COMFYUI_PATH/temp}"
: "${IMAGE_PORT:=8001}"
: "${COMFYUI_PORT:=8188}"
: "${GPU_INDEX:=0}"
if [[ "${AICC_PROFILE:-}" == duo ]]; then GPU_INDEX=0; fi
: "${IMAGE_MODELS_CONFIG:=$SCRIPT_DIR/bridge/config/models.json}"
case "${AICC_PROFILE:-}" in
  movie-image|movie-video)
    IMAGE_MODELS_CONFIG="$SCRIPT_DIR/bridge/config/models.$AICC_PROFILE.json"
    IMAGE_CONCURRENCY=1
    GPU_INDEX=0
    ;;
esac
: "${MODEL_DIR:=$STORAGE_PATH/models}"
: "${BRIDGE_MEMORY_MODE:=auto}"
: "${GPU_RUNTIME_PROFILE:=$STORAGE_PATH/runpod/resource-profile.json}"
: "${IMAGE_JOB_DIR:=$STORAGE_PATH/runpod/jobs/images}"
: "${VIDEO_JOB_DIR:=$STORAGE_PATH/runpod/jobs/videos}"

for port in "$IMAGE_PORT" "$COMFYUI_PORT"; do
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || die "พอร์ตต้องอยู่ในช่วง 1–65535"
done
[[ "$IMAGE_PORT" != "$COMFYUI_PORT" ]] || die "พอร์ต Bridge และ ComfyUI ต้องต่างกัน"

PID_DIR="$STORAGE_PATH/runpod/pids"
LOG_DIR="$STORAGE_PATH/logs"
source "$SCRIPT_DIR/venv-path.sh" use
BRIDGE_DIR="$SCRIPT_DIR/bridge"

for cmd in nvidia-smi curl python3 mountpoint realpath; do command -v "$cmd" >/dev/null 2>&1 || die "ไม่พบคำสั่ง $cmd"; done
[[ "$STORAGE_PATH" == "$AICC_LOCAL_ROOT" && -w "$STORAGE_PATH" ]] || die "runtime ต้องอยู่บนดิสก์ใน Pod"

assert_workspace_path() {
  local label="$1" path="$2" resolved
  resolved="$(realpath -m -- "$path")"
  case "$resolved" in "$STORAGE_PATH"|"$STORAGE_PATH"/*) ;; *) die "$label ต้องอยู่ใต้ $STORAGE_PATH: $resolved" ;; esac
}
assert_workspace_path PROJECT_SCRIPT_DIR "$SCRIPT_DIR"
assert_workspace_path PID_DIR "$PID_DIR"
assert_workspace_path LOG_DIR "$LOG_DIR"
assert_workspace_path HF_HOME "$HF_HOME"
assert_workspace_path COMFYUI_PATH "$COMFYUI_PATH"
assert_workspace_path COMFYUI_OUTPUT_DIR "$COMFYUI_OUTPUT_DIR"
assert_workspace_path COMFYUI_TEMP_DIR "$COMFYUI_TEMP_DIR"
assert_workspace_path IMAGE_MODELS_CONFIG "$IMAGE_MODELS_CONFIG"
assert_workspace_path MODEL_DIR "$MODEL_DIR"
assert_workspace_path GPU_RUNTIME_PROFILE "$GPU_RUNTIME_PROFILE"
assert_workspace_path IMAGE_JOB_DIR "$IMAGE_JOB_DIR"
assert_workspace_path VIDEO_JOB_DIR "$VIDEO_JOB_DIR"
mkdir -p "$PID_DIR" "$LOG_DIR"
export HF_HOME XDG_CACHE_HOME="$STORAGE_PATH/.cache" TORCH_HOME="$STORAGE_PATH/.cache/torch"
export CUDA_CACHE_PATH="$STORAGE_PATH/.cache/cuda" TRITON_CACHE_DIR="$STORAGE_PATH/.cache/triton"
exec 8>"$PID_DIR/start.lock"
flock -n 8 || die "มีคำสั่งเริ่มบริการทำงานอยู่แล้ว"

validate_secret() {
  local label="$1" value="$2"
  [[ -n "$value" && "$value" != REPLACE_* && ${#value} -ge 32 ]] || die "$label ต้องแทน placeholder ด้วย Secret อย่างน้อย 32 ตัวอักษร"
}

get_gpu_mem() {
  local raw
  raw="$(nvidia-smi -i "$GPU_INDEX" --query-gpu=memory.total,memory.free --format=csv,noheader,nounits 2>/dev/null | head -n 1)"
  [[ -n "$raw" ]] || die "อ่าน GPU $GPU_INDEX ไม่ได้"
  printf '%s' "$raw"
}

verify_media_store "$MODE"
GPU_MEMORY_ROW="$(get_gpu_mem)"
log "GPU $GPU_INDEX memory (MiB total,free): $GPU_MEMORY_ROW"

pid_file() { printf '%s/%s.pid' "$PID_DIR" "$1"; }
process_matches_expected() {
  local name="$1" pid="$2" cmdline
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$name" in
    comfyui) [[ "$cmdline" == *"/ComfyUI/main.py"* ]] ;;
    bridge) [[ "$cmdline" == *"/runpod/bridge/main.py"* ]] ;;
    *) return 1 ;;
  esac
}

service_running() {
  local name="$1" file pid
  file="$(pid_file "$name")"
  [[ -f "$file" ]] || return 1
  read -r pid < "$file" || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] || { rm -f -- "$file"; return 1; }
  if ! kill -0 "$pid" 2>/dev/null || ! process_matches_expected "$name" "$pid"; then
    rm -f -- "$file"
    return 1
  fi
  return 0
}

SERVICE_STARTED=0
start_service() {
  local name="$1" log_file="$2"; shift 2
  local file pid
  file="$(pid_file "$name")"
  if service_running "$name"; then
    log "$name ทำงานอยู่แล้ว (PID $(cat "$file")); ไม่เริ่มซ้ำ"
    SERVICE_STARTED=0
    return 0
  fi
  rm -f -- "$file"
  log "เริ่ม $name (log: $log_file)"
  nohup python3 "$SCRIPT_DIR/supervise.py" "$PID_DIR" "$name" "$@" 8>&- >> "$log_file" 2>&1 < /dev/null &
  pid=$!
  SERVICE_STARTED=1
  printf '%s\n' "$pid" > "$file"
  chmod 600 "$file"
  sleep 0.2
  kill -0 "$pid" 2>/dev/null || die "$name ปิดตัวทันที ตรวจ $log_file"
}

wait_http() {
  local name="$1" url="$2" expected="$3" attempts="${4:-60}" i body
  # Probe promptly while preserving the full timeout on cold starts.
  for ((i=1; i<=attempts+5; i++)); do
    if ! service_running "$name"; then
      die "$name หยุดก่อน Health check ผ่าน ตรวจ $LOG_DIR/${name}.log"
    fi
    body="$(curl -fsS --max-time 3 "$url" 2>/dev/null || true)"
    if [[ -n "$body" ]]; then
      if [[ "$expected" == "any-200" ]]; then
        log "$name Health check ผ่าน"
        return 0
      fi
      if python3 - "$expected" "$body" <<'PY'
import json,sys
key, body = sys.argv[1], sys.argv[2]
try:
    data=json.loads(body)
except Exception:
    raise SystemExit(1)
value=data
for part in key.split("."):
    value=value.get(part) if isinstance(value,dict) else None
raise SystemExit(0 if value is True or value == "ok" else 1)
PY
      then
        log "$name Health check ผ่าน"
        return 0
      fi
    fi
    if (( i <= 6 )); then sleep 0.4; else sleep 2; fi
  done
  die "$name Health check timeout ที่ $url — ตรวจ $LOG_DIR/${name}.log"
}

STARTED_THIS_RUN=()
cleanup_on_error() {
  local status=$? index name file pid wait_count
  if (( status != 0 )); then
    log "เกิดข้อผิดพลาด; rollback เฉพาะบริการที่เริ่มในรอบนี้ตามลำดับย้อนกลับ"
    for ((index=${#STARTED_THIS_RUN[@]}-1; index>=0; index--)); do
      name="${STARTED_THIS_RUN[$index]}"
      file="$(pid_file "$name")"
      [[ -f "$file" ]] || continue
      read -r pid < "$file" || true
      if [[ ! "$pid" =~ ^[0-9]+$ ]] || ! process_matches_expected "$name" "$pid"; then
        log "ไม่ kill PID ของ $name เพราะไม่ตรงกับ process ที่คาดไว้"
        continue
      fi
      kill -TERM "$pid" 2>/dev/null || true
      for ((wait_count=0; wait_count<10; wait_count++)); do
        if ! kill -0 "$pid" 2>/dev/null; then break; fi
        if ! process_matches_expected "$name" "$pid"; then break; fi
        sleep 1
      done
      if kill -0 "$pid" 2>/dev/null && process_matches_expected "$name" "$pid"; then
        log "$name ยังไม่ปิดหลัง rollback timeout — ส่ง SIGKILL"
        kill -KILL "$pid" 2>/dev/null || true
      fi
      rm -f -- "$file"
    done
  fi
  exit "$status"
}
trap cleanup_on_error EXIT

need_image=1

if (( need_image )); then
  validate_secret IMAGE_API_KEY "${IMAGE_API_KEY:-}"
  [[ -x "$COMFY_VENV/bin/python" && -f "$COMFYUI_PATH/main.py" ]] || die "ไม่พบ ComfyUI environment; รัน setup.sh ก่อน"
  [[ -x "$BRIDGE_VENV/bin/python" && -f "$BRIDGE_DIR/main.py" ]] || die "ไม่พบ Bridge environment; รัน setup.sh ก่อน"
  [[ -f "$IMAGE_MODELS_CONFIG" ]] || die "ไม่พบ IMAGE_MODELS_CONFIG: $IMAGE_MODELS_CONFIG"
  python3 -m json.tool "$IMAGE_MODELS_CONFIG" >/dev/null || die "IMAGE_MODELS_CONFIG ไม่ใช่ JSON ที่ถูกต้อง"
  if ! python3 - "$IMAGE_MODELS_CONFIG" <<'PY'
import json,sys
obj=json.load(open(sys.argv[1],encoding="utf-8"))
models=obj.get("models",[])
if not isinstance(models,list): raise SystemExit(1)
active=[m for m in models if isinstance(m,dict) and m.get("enabled") is True]
print(f"Enabled image models: {len(active)}")
PY
  then die "อ่านรายการ image models ไม่ได้"; fi
  # No checkpoint names/weights are inserted here. Phase 4 deliberately left this config fail-closed.
  if ! python3 - "$IMAGE_MODELS_CONFIG" <<'PY'
import json,sys
obj=json.load(open(sys.argv[1],encoding="utf-8"))
raise SystemExit(0 if any(isinstance(m,dict) and m.get("enabled") is True for m in obj.get("models",[]) + obj.get("video_models",[])) else 1)
PY
  then
    log "คำเตือน: config ไม่มี image model ที่ enabled; Bridge จะขึ้นได้แต่ /v1/models จะว่างและยัง Generate ไม่ได้"
  fi
fi

# Prevent a silent port collision with a process not managed by these PID files.
ports_to_check=()
if (( need_image )); then ports_to_check+=("$IMAGE_PORT" "$COMFYUI_PORT"); fi
for port in "${ports_to_check[@]}"; do
  managed_name=""
  case "$port" in
    "$IMAGE_PORT") managed_name=bridge ;;
    "$COMFYUI_PORT") managed_name=comfyui ;;
  esac
  if [[ -n "$managed_name" ]] && service_running "$managed_name"; then
    continue
  fi
  python3 "$SCRIPT_DIR/port_cleanup.py" "$port"
done

if (( need_image )); then
  # ComfyUI must remain loopback-only. Only the authenticated Bridge is exposed to RunPod Proxy.
  COMFY_MEMORY_ARGS=()
  if ! service_running comfyui; then
    RESOURCE_ARGS=(--storage "$STORAGE_PATH" --comfy-path "$COMFYUI_PATH" --python "$COMFY_VENV/bin/python"
      --models-config "$IMAGE_MODELS_CONFIG" --model-dir "$MODEL_DIR" --gpu-index "$GPU_INDEX"
      --mode "$BRIDGE_MEMORY_MODE" --output "$GPU_RUNTIME_PROFILE")
    if [[ "${IMAGE_CPU_VAE:-0}" == "1" ]]; then RESOURCE_ARGS+=(--cpu-vae); fi
    # The installed ComfyUI --help is authoritative; unsupported/conflicting CLI flags are never guessed.
    PYTHONPATH="$SCRIPT_DIR" "$BRIDGE_VENV/bin/python" "$BRIDGE_DIR/resource_manager.py" "${RESOURCE_ARGS[@]}" || die "Adaptive resource preflight ไม่ผ่าน"
    COMFY_ARGS_TEXT="$("$BRIDGE_VENV/bin/python" - "$GPU_RUNTIME_PROFILE" "$COMFYUI_TEMP_DIR" "$COMFYUI_PATH" <<'PY'
import json,sys
from pathlib import Path
profile=json.load(open(sys.argv[1],encoding="utf-8"))
args=list(profile["cliFlags"])
if "--temp-directory" in profile["supportedFlags"]:
    args += ["--temp-directory",sys.argv[2]]
elif Path(sys.argv[2]).resolve() != (Path(sys.argv[3])/"temp").resolve():
    raise SystemExit("Installed ComfyUI cannot use the configured temp directory")
for arg in args:
    print(arg)
PY
    )" || die "อ่าน Adaptive launch arguments ไม่ได้"
    if [[ -n "$COMFY_ARGS_TEXT" ]]; then mapfile -t COMFY_MEMORY_ARGS <<< "$COMFY_ARGS_TEXT"; fi
  else
    log "ComfyUI ทำงานอยู่แล้ว; คงโปรไฟล์ที่ใช้งานจริงไว้ (เปลี่ยน CLI Memory Mode ต้องหยุด/เริ่ม worker ในช่วงไม่มีงาน)"
  fi
  if [[ "${IMAGE_BOOTSTRAP:-}" == 1 ]]; then
    COMFY_MEMORY_ARGS+=(--disable-all-custom-nodes)
    if [[ -s "$STORAGE_PATH/runpod/comfy-nodes.txt" ]]; then
      mapfile -t approved < "$STORAGE_PATH/runpod/comfy-nodes.txt"
      COMFY_MEMORY_ARGS+=(--whitelist-custom-nodes "${approved[@]}")
    fi
  fi
  if [[ -n "${AICC_COMFY_MODEL_PATHS:-}" ]]; then
    COMFY_MEMORY_ARGS+=(--extra-model-paths-config "$AICC_COMFY_MODEL_PATHS")
  fi
  start_service comfyui "$LOG_DIR/comfyui.log" env CUDA_VISIBLE_DEVICES="$GPU_INDEX" \
    "$COMFY_VENV/bin/python" "$COMFYUI_PATH/main.py" --listen 127.0.0.1 --port "$COMFYUI_PORT" \
    --output-directory "$COMFYUI_OUTPUT_DIR" "${COMFY_MEMORY_ARGS[@]}"
  if (( SERVICE_STARTED )); then STARTED_THIS_RUN+=(comfyui); fi
  wait_http comfyui "http://127.0.0.1:$COMFYUI_PORT/system_stats" any-200 90

  if [[ "${AICC_PROFILE:-}" == duo ]]; then IMAGE_CONCURRENCY=1; fi
  # Secret goes through the process environment (prefix assignment), never argv: `env KEY=...`
  # would expose it in `ps` and /proc/<pid>/cmdline.
  bridge_host=0.0.0.0
  IMAGE_API_KEY="$IMAGE_API_KEY" start_service bridge "$LOG_DIR/bridge.log" env HOST="$bridge_host" PORT="$IMAGE_PORT" \
    IMAGE_MODELS_CONFIG="$IMAGE_MODELS_CONFIG" \
    IMAGE_REQUEST_TIMEOUT="${IMAGE_REQUEST_TIMEOUT:-280}" IMAGE_COMFY_TIMEOUT="${IMAGE_COMFY_TIMEOUT:-240}" \
    IMAGE_NETWORK_TIMEOUT="${IMAGE_NETWORK_TIMEOUT:-30}" IMAGE_POLL_INTERVAL="${IMAGE_POLL_INTERVAL:-0.5}" \
    IMAGE_MAX_UPLOAD_BYTES="${IMAGE_MAX_UPLOAD_BYTES:-12582912}" IMAGE_MAX_IMAGES="${IMAGE_MAX_IMAGES:-4}" \
    IMAGE_MAX_SIDE="${IMAGE_MAX_SIDE:-1536}" IMAGE_MAX_PIXELS="${IMAGE_MAX_PIXELS:-1572864}" \
    IMAGE_MAX_STEPS="${IMAGE_MAX_STEPS:-80}" IMAGE_CONCURRENCY="${IMAGE_CONCURRENCY:-1}" \
    IMAGE_QUEUE_MAX="${IMAGE_QUEUE_MAX:-4}" IMAGE_MASK_BLUR="${IMAGE_MASK_BLUR:-4}" \
    STORAGE_PATH="$STORAGE_PATH" MODEL_DIR="$MODEL_DIR" COMFYUI_PATH="$COMFYUI_PATH" GPU_INDEX="$GPU_INDEX" \
    COMFYUI_OUTPUT_DIR="$COMFYUI_OUTPUT_DIR" COMFYUI_TEMP_DIR="$COMFYUI_TEMP_DIR" \
    BRIDGE_MEMORY_MODE="$BRIDGE_MEMORY_MODE" GPU_RUNTIME_PROFILE="$GPU_RUNTIME_PROFILE" \
    IMAGE_JOB_DIR="$IMAGE_JOB_DIR" VIDEO_JOB_DIR="$VIDEO_JOB_DIR" \
    IMAGE_JOB_QUEUE_TIMEOUT="${IMAGE_JOB_QUEUE_TIMEOUT:-86400}" \
    IMAGE_JOB_MAX_SECONDS="${IMAGE_JOB_MAX_SECONDS:-14400}" IMAGE_JOB_LOAD_TIMEOUT="${IMAGE_JOB_LOAD_TIMEOUT:-3600}" \
    IMAGE_JOB_PROCESSING_TIMEOUT="${IMAGE_JOB_PROCESSING_TIMEOUT:-10800}" \
    IMAGE_JOB_NO_PROGRESS_TIMEOUT="${IMAGE_JOB_NO_PROGRESS_TIMEOUT:-1800}" \
    IMAGE_JOB_NETWORK_GRACE="${IMAGE_JOB_NETWORK_GRACE:-180}" IMAGE_JOB_DOWNLOAD_TIMEOUT="${IMAGE_JOB_DOWNLOAD_TIMEOUT:-180}" \
    IMAGE_JOB_CANCEL_TIMEOUT="${IMAGE_JOB_CANCEL_TIMEOUT:-15}" \
    IMAGE_JOB_RETENTION_SECONDS="${IMAGE_JOB_RETENTION_SECONDS:-604800}" \
    IMAGE_JOB_KEY_RETENTION_SECONDS="${IMAGE_JOB_KEY_RETENTION_SECONDS:-2592000}" \
    IMAGE_JOB_MAX_RECORDS="${IMAGE_JOB_MAX_RECORDS:-1000}" \
    IMAGE_JOB_STORAGE_MAX_BYTES="${IMAGE_JOB_STORAGE_MAX_BYTES:-10737418240}" \
    IMAGE_JOB_DISK_RESERVE_BYTES="${IMAGE_JOB_DISK_RESERVE_BYTES:-1073741824}" \
    IMAGE_JOB_OOM_RETRIES="${IMAGE_JOB_OOM_RETRIES:-1}" GPU_HOURLY_RATE="${GPU_HOURLY_RATE:-0}" \
    PUBLIC_NSFW_THRESHOLD="${PUBLIC_NSFW_THRESHOLD:-0.30}" \
    COMFYUI_URL="http://127.0.0.1:$COMFYUI_PORT" PYTHONPATH="$BRIDGE_DIR:$SCRIPT_DIR" \
    CUDA_VISIBLE_DEVICES="$GPU_INDEX" "$BRIDGE_VENV/bin/python" "$BRIDGE_DIR/main.py"
  if (( SERVICE_STARTED )); then STARTED_THIS_RUN+=(bridge); fi
  wait_http bridge "http://127.0.0.1:$IMAGE_PORT/health" comfyui 60
  log "Studio รุ่นใหม่ใช้ Async Image Jobs: POST รับ Job ID แล้วติดตามผลด้วย HTTP สั้น ไม่ผูกเวลาสร้างภาพกับ Proxy"
  log "OpenAI Images API แบบ synchronous ยังใช้ได้สำหรับ client เดิม; งานยาวควรเปลี่ยนมาใช้ /v1/images/jobs"
fi

# Successful start: do not run cleanup trap.
trap - EXIT
log "ComfyUI และ Bridge ตอบ health check แล้ว ตรวจ /v1/models ด้วย Key ก่อนส่งงาน"
