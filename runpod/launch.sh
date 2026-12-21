#!/usr/bin/env bash
# Called under the per-Pod bootstrap lock held by install.sh.
set -Eeuo pipefail
umask 077
cd "$AICC_HOME"
export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/install.json"
profile="$AICC_PROFILE"
export ENV_FILE="$AICC_HOME/.env"
if [[ "$profile" == wan ]]; then export AICC_STATUS="$AICC_LOCAL_ROOT/runpod/wan-install.json"; fi
if [[ "${AICC_PLAN:-0}" == 1 ]]; then exec python3 prepare.py --plan; fi
[[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || { echo "ไม่พบ RUNPOD_POD_ID"; exit 1; }
for cmd in nvidia-smi ss timeout; do command -v "$cmd" >/dev/null || { echo "ต้องมี $cmd"; exit 1; }; done
unset RUNPOD_COMBO
case "$profile" in
  combo) export RUNPOD_COMBO=1 ;;
  hyperswap) command -v ffmpeg >/dev/null; command -v python3.12 >/dev/null ;;
esac
python3 prepare.py --check
port=0
if [[ "$profile" != wan ]]; then
  port="$(python3 pod_ports.py)"
  export AICC_PUBLIC_PORT="$port"
  unset RUNPOD_API_KEY
  bash stop.sh all
  private="$(python3 pod_ports.py --private)"
  read -r AICC_COMFY_PORT AICC_OLLAMA_PORT <<< "$private"
  export AICC_COMFY_PORT AICC_OLLAMA_PORT
  # Invalidate a previous pairing before the new service can accept claims.
  rm -f -- "$AICC_LOCAL_ROOT/runpod/.pair-$port.json" "$AICC_LOCAL_ROOT/RunPod-$port.png"
  # A port probe must never evict another application's listeners.
  if [[ "${AICC_TAKEOVER:-0}" == 1 ]]; then
    case "$profile" in
      14|32|vl) python3 chat-takeover.py "$port" ;;
      combo|hyperswap) python3 chat-takeover.py "$port" --combo ;;
    esac
  fi
  if [[ "$profile" =~ ^(image|video|combo)$ ]]; then python3 prepare.py --ports; fi
fi
python3 -u prepare.py "$port"
unset HF_TOKEN HUGGING_FACE_HUB_TOKEN RUNPOD_API_KEY
trap 'python3 prepare.py --failed' ERR
case "$profile" in
  14|32) bash story-bootstrap.sh "${profile}B" ;;
  vl) bash qwen3-vl-8b-abliterated.sh ;;
  combo) bash qwen3-vl-8b-abliterated.sh --combo; bash image_quickstart.sh ;;
  image|video) bash image_quickstart.sh ;;
  hyperswap) bash hyperswap-1a.sh ;;
  wan) echo 'ตรวจไฟล์ Wan แล้ว ไม่ได้รีสตาร์ตบริการ'; exit 0 ;;
esac
if [[ "$profile" == hyperswap && "${AICC_SWAP_CONSENT:-0}" != 1 ]]; then
  python3 prepare.py --unverified
else
  python3 prepare.py --ready
  echo "MODEL READY ($profile)"
fi
