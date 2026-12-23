#!/usr/bin/env bash
# Called under the per-Pod bootstrap lock held by install.sh.
set -Eeuo pipefail
umask 077
cd "$AICC_HOME"
export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/install.json"
profile="$AICC_PROFILE"
case "$profile" in
  volume|scan|migrate)
    if [[ "${AICC_PLAN:-0}" == 1 ]]; then echo "plan only • $profile"; exit 0; fi
    export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/volume.json"
    exec python3 -u prepare.py "--$profile" ;;
  coder) export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/coder-install.json" ;;
esac
export AICC_PIN_STORAGE=1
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
unset RUNPOD_COMBO
case "$profile" in
  duo)
    command -v nvcc >/dev/null && [[ "$(uname -m)" == x86_64 ]] || {
      echo 'มะลิ + พู่กัน ต้องใช้ CUDA development template บน Linux x86-64' >&2; exit 1; }
    export GPU_INDEX=0
    ;;
  combo) export RUNPOD_COMBO=1 ;;
  hyperswap) command -v ffmpeg >/dev/null; command -v python3.12 >/dev/null ;;
esac
python3 prepare.py --check
# ปกติผู้ใช้ลบ Pod ส่วนตัวหลังใช้งาน จึงมักไม่มีงานเดิมที่ต้องทำต่อ
# ทุกชุดให้งานติดตั้งใหม่มาก่อน เพื่อให้ใช้คำสั่งเดียวได้โดยไม่ต้องเคลียร์ GPU หรือพอร์ตเอง
echo 'หยุดบริการ AI และงาน GPU เดิมใน Pod'
python3 chat-takeover.py
bash stop.sh all
if [[ -n "${AICC_REMOVE:-}" ]]; then
  python3 prepare.py --remove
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
  if [[ "$profile" =~ ^(image|video|combo|duo|sulphur)$ ]]; then python3 prepare.py --ports; fi
fi
python3 -u prepare.py "$port"
unset HF_TOKEN HUGGING_FACE_HUB_TOKEN RUNPOD_API_KEY AICC_RUNPOD_READ_KEY
source "$AICC_HOME/model-env.sh"
trap 'python3 prepare.py --failed' ERR
case "$profile" in
  14|32) bash story-bootstrap.sh "${profile}B" ;;
  vl) bash vision-chat.sh ;;
  duo) bash qwen4-prompt.sh --duo; bash image_quickstart.sh ;;
  combo) bash vision-chat.sh --combo; bash image_quickstart.sh ;;
  image|video|sulphur) bash image_quickstart.sh ;;
  hyperswap) bash hyperswap-1a.sh ;;
  wan) echo 'ตรวจไฟล์ Wan แล้ว ไม่เปิดบริการใหม่'; exit 0 ;;
esac
# Each service checks its local API. Private pairing also requires the authenticated RunPod proxy.
if [[ "${AICC_SHARE:-0}" != 1 ]]; then
  # Issue exactly one code, including for combo, using the service's own segno venv.
  case "$profile" in
    14|32|vl) role=chat; venv=runpod/chat-gateway/venv ;;
    image|video|sulphur) role=studio; venv=venvs/bridge ;;
    combo|duo) role=combo; venv=venvs/bridge ;;
    hyperswap) role=hyperswap; venv=runpod/hyperswap/venv ;;
    *) exit 2 ;;
  esac
  "$AICC_LOCAL_ROOT/$venv/bin/python" "$AICC_HOME/bridge/pod_pair.py" "$port" "$role"
  echo "API READY ($profile) • เปิดไฟล์ RunPod-$port.png เพื่อเชื่อมต่อ"
fi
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
if [[ "${AICC_SHARE:-0}" == 1 ]]; then
  exec bash "$AICC_HOME/start-share.sh" "$profile" "$port"
fi
