#!/usr/bin/env bash
# Called under the per-Pod bootstrap lock held by install.sh.
set -Eeuo pipefail
umask 077
# Always use the Pod itself, even when called without the entry wrapper.
export AICC_POD_DISK_ONLY=1 AICC_STORAGE=local AICC_DIRECT_MODELS=0 AICC_WORKSPACE_QR=0
cd "$AICC_HOME"
if [[ "${AICC_ELECTION:-}" == 1 ]]; then flock -u 6; exec 6>&-; fi
export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/install.json"
profile="$AICC_PROFILE"
mark_stage() {
  printf '[startup] %s %ds\n' "$1" "$((SECONDS - stage_start))"
  stage_start=$SECONDS
}
stage_start=$SECONDS
if [[ "${AICC_STARTED:-}" =~ ^[0-9]+$ ]]; then
  echo "[startup] bootstrap $(( $(date +%s) - AICC_STARTED ))s"
fi
case "$profile" in
  clean-retired) exec python3 -u clean_retired.py ;;
  volume|migrate) echo "ยกเลิกการตรวจ/ย้าย Volume แล้ว ไม่มีการแก้ไฟล์บน Volume" >&2; exit 2 ;;
  scan)
    if [[ "${AICC_PLAN:-0}" == 1 ]]; then echo "plan only • $profile"; exit 0; fi
    export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/volume.json"
    exec python3 -u prepare.py "--$profile" ;;
  coder) export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/coder-install.json" ;;
esac
export AICC_PIN_STORAGE=1
if [[ "${AICC_PLAN:-0}" != 1 ]]; then
  printf '{}\n' > "$AICC_LOCAL_ROOT/runpod/runtime-status.json.tmp"
  mv -T "$AICC_LOCAL_ROOT/runpod/runtime-status.json.tmp" "$AICC_LOCAL_ROOT/runpod/runtime-status.json"
fi
# Hold this only for the service handoff. Jobs on all profiles use shared locks.
begin_gpu_handoff() {
  [[ ! -L "$AICC_LOCAL_ROOT/runpod/gpu.lock" ]] || exit 1
  exec 7>"$AICC_LOCAL_ROOT/runpod/gpu.lock"
  echo "ตรวจว่า GPU lock เดิมถูกคืนแล้ว"
  flock -w 5 7 || { echo "GPU ยังทำงานอยู่ ยกเลิกการสลับ" >&2; exit 1; }
  AICC_FREE_TARGET="$(python3 "$AICC_HOME/bridge/gpu_control.py")"
}
end_gpu_handoff() {
  local free
  free="$(python3 "$AICC_HOME/bridge/gpu_control.py" "$AICC_FREE_TARGET")"
  echo "ตรวจ VRAM หลังหยุดบริการแล้ว ว่าง $free MiB"
  exec 7>&-
}
export -f begin_gpu_handoff end_gpu_handoff
if [[ "$profile" == coder ]]; then exec bash "$AICC_HOME/coder.sh"; fi
if [[ "$profile" == qwen4 ]]; then exec bash "$AICC_HOME/qwen4-prompt.sh"; fi
export ENV_FILE="$AICC_HOME/.env"
if [[ "$profile" == wan ]]; then export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/wan-install.json"; fi
if [[ "${AICC_PLAN:-0}" == 1 ]]; then exec python3 prepare.py --plan; fi
[[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || { echo "ไม่พบ RUNPOD_POD_ID"; exit 1; }
# Removal alone stops project services without launching a GPU or network probe.
if [[ "$profile" == remove ]]; then
  python3 prepare.py --check
  bash stop.sh all
  exec python3 prepare.py --remove
fi
for cmd in nvidia-smi ss timeout; do command -v "$cmd" >/dev/null || { echo "ต้องมี $cmd"; exit 1; }; done
case "$profile" in
  duo)
    command -v nvcc >/dev/null && [[ "$(uname -m)" == x86_64 ]] || {
      echo 'มะลิ + พู่กัน ต้องใช้ CUDA development template บน Linux x86-64' >&2; exit 1; }
    python3 bridge/mali_config.py >/dev/null
    export GPU_INDEX=0
    ;;
  hyperswap) command -v ffmpeg >/dev/null; command -v python3.12 >/dev/null ;;
esac
python3 prepare.py --check
mark_stage preflight
begin_gpu_handoff
echo 'หยุดบริการ AI และงาน GPU เดิมใน Pod'
bash stop.sh all
python3 chat-takeover.py
end_gpu_handoff
if [[ -n "${AICC_REMOVE:-}" ]]; then
  python3 prepare.py --remove
  if [[ "$profile" == movie-video && "$AICC_REMOVE" == movie-image ]]; then
    python3 -c 'import os, pathlib, remove_model
root = pathlib.Path(os.environ["AICC_LOCAL_ROOT"])
if remove_model.plan(root, "movie-image", "movie-video"):
    raise SystemExit("ยังมีไฟล์ทิวาอยู่ หยุดก่อนดาวน์โหลดเวหา")'
  fi
  unset AICC_REMOVE
fi
port=0
if [[ "$profile" != wan ]]; then
  port="$(python3 pod_ports.py)"
  export AICC_PUBLIC_PORT="$port"
  private="$(python3 pod_ports.py --private)"
  read -r AICC_COMFY_PORT AICC_OLLAMA_PORT <<< "$private"
  export AICC_COMFY_PORT AICC_OLLAMA_PORT
  # Invalidate a previous pairing before the new service can accept claims.
  rm -f -- "$AICC_LOCAL_ROOT/runpod/.pair-$port.json" "$AICC_LOCAL_ROOT/RunPod-$port.png"
  if [[ "$profile" =~ ^(movie-image|movie-video|image|video|duo|sulphur)$ ]]; then python3 prepare.py --ports; fi
fi
mark_stage handoff
python3 -u prepare.py "$port"
mark_stage storage-and-hardware
unset HF_TOKEN HUGGING_FACE_HUB_TOKEN RUNPOD_API_KEY AICC_RUNPOD_READ_KEY
source "$AICC_HOME/model-env.sh"
trap 'python3 prepare.py --failed' ERR
case "$profile" in
  duo) bash qwen4-prompt.sh --duo; mark_stage mali; bash image_quickstart.sh ;;
  movie-image|movie-video|image|video|sulphur) bash image_quickstart.sh ;;
  hyperswap) bash hyperswap-1a.sh ;;
  wan) echo 'ตรวจไฟล์ Wan แล้ว ไม่เปิดบริการใหม่'; exit 0 ;;
esac
mark_stage service
# Each service checks its local API. Private pairing also requires the authenticated RunPod proxy.
{
  # Issue exactly one code, including for combo, using the service's own segno venv.
  case "$profile" in
    movie-image|movie-video|image|video|sulphur) role=studio; venv=venvs/bridge ;;
    duo) role=combo; venv=venvs/bridge ;;
    hyperswap) role=hyperswap; venv=runpod/hyperswap/venv ;;
    *) exit 2 ;;
  esac
  "$AICC_LOCAL_ROOT/$venv/bin/python" "$AICC_HOME/bridge/pod_pair.py" "$port" "$role"
  echo "API READY ($profile) • เปิดไฟล์ RunPod-$port.png เพื่อเชื่อมต่อ"
}
if [[ "$profile" == hyperswap && "${AICC_SWAP_CONSENT:-0}" != 1 ]]; then
  python3 prepare.py --unverified
else
  python3 prepare.py --ready
  if [[ "$profile" == hyperswap || "${AICC_TEST_INFERENCE:-0}" == 1 ]]; then
    echo "MODEL READY ($profile)"
  else
    echo "คำขอแรกอาจใช้เวลาโหลดโมเดลเข้า GPU"
  fi
fi
