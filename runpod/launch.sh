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
port=8001
case "$profile" in
  14|32) port="${STORY_PORT:-8000}" ;;
  vl) port="${VISION_PORT:-8000}" ;;
  combo) export RUNPOD_COMBO=1 ;;
  hyperswap) command -v ffmpeg >/dev/null; command -v python3.12 >/dev/null ;;
esac
[[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && (( port >= 1024 && port <= 65535 )) || exit 2
if [[ "$profile" =~ ^(14|32|vl)$ && "$port" == 8001 ]]; then exit 2; fi
export AICC_PUBLIC_PORT="$port"
python3 prepare.py --check
if [[ "$profile" != wan ]]; then
  bash stop.sh all
  # Invalidate a previous pairing before the new service can accept claims.
  rm -f -- "$AICC_LOCAL_ROOT/runpod/.pair-$port.json" "$AICC_LOCAL_ROOT/RunPod-$port.png"
  case "$profile" in
    14|32|vl) python3 chat-takeover.py "$port" ;;
    combo|hyperswap) python3 chat-takeover.py "$port" --combo ;;
    image|video) python3 prepare.py --ports ;;
  esac
fi
python3 -u prepare.py "$port"
unset HF_TOKEN HUGGING_FACE_HUB_TOKEN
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
