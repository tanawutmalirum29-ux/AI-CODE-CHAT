#!/usr/bin/env bash
# One command: ติดตั้ง ComfyUI + Bridge พร้อม Qwen image profile และ Wan video profile
# ใช้: bash /workspace/AI-CODE-CHAT/runpod/image_quickstart.sh
set -Eeuo pipefail
DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
ENV_FILE="$DIR/.env"
QWEN_CHECKPOINT="v23/Qwen-Rapid-AIO-NSFW-v23.safetensors"
MODEL_ID="qwen-rapid-aio-nsfw-v23"

log() { printf '[image-quickstart] %s\n' "$*"; }
die() { printf '[image-quickstart] ERROR: %s\n' "$*" >&2; exit 1; }
rand_key() { echo "sk-$(python3 -c 'import secrets;print(secrets.token_hex(24))')"; }

if [[ ! -f "$ENV_FILE" ]]; then
  sed -e "s|^IMAGE_API_KEY=.*|IMAGE_API_KEY=$(rand_key)|" "$DIR/.env.example" > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  log "สร้าง runpod/.env ใหม่"
else
  if grep -q '^IMAGE_API_KEY=REPLACE' "$ENV_FILE"; then
    sed -i "s|^IMAGE_API_KEY=.*|IMAGE_API_KEY=$(rand_key)|" "$ENV_FILE"
  fi
  chmod 600 "$ENV_FILE"
fi

# shellcheck disable=SC1090
source "$ENV_FILE"
: "${STORAGE_PATH:=/workspace}"
: "${HF_HOME:=$STORAGE_PATH/.cache/huggingface}"
: "${COMFYUI_PATH:=$STORAGE_PATH/ComfyUI}"
: "${IMAGE_PORT:=8001}"

QWEN_CHECKPOINT_PATH="$COMFYUI_PATH/models/checkpoints/$QWEN_CHECKPOINT"
[[ -s "$QWEN_CHECKPOINT_PATH" ]] || die "ไม่พบ Qwen checkpoint ที่ $QWEN_CHECKPOINT_PATH — วางไฟล์ Qwen v23 ใน ComfyUI/models/checkpoints/v23 ก่อน"

bash "$DIR/setup.sh"

MODELS_JSON="${IMAGE_MODELS_CONFIG:-$DIR/bridge/config/models.json}"
MODELS_TMP="${MODELS_JSON}.tmp.$$"
mkdir -p "$(dirname "$MODELS_JSON")"
cp "$DIR/bridge/config/models.qwen-rapid-aio-nsfw-v23.json" "$MODELS_TMP"
chmod 640 "$MODELS_TMP"
mv -f "$MODELS_TMP" "$MODELS_JSON"
log "ตั้งค่า RunPod สำหรับ Qwen v23 (ภาพ) และ Wan 2.2 TI2V-5B (วิดีโอ; จะขึ้นเมื่อ weights พร้อม)"

bash "$DIR/start.sh" image

IMAGE_API_KEY="$(grep '^IMAGE_API_KEY=' "$ENV_FILE" | cut -d= -f2-)"
POD="${RUNPOD_POD_ID:-YOUR_POD_ID}"
OUT="$DIR/CONNECT_IMAGE.txt"
cat > "$OUT" <<TXT
=========== วางในแอป: Studio -> 🔌 เชื่อม GPU -> ภาพ ===========
ลิงก์ : https://$POD-$IMAGE_PORT.proxy.runpod.net/v1   (หรือใส่แค่ Pod ID: $POD)
Key   : $IMAGE_API_KEY
โมเดล : $MODEL_ID  (แอปเลือกให้อัตโนมัติ)
Qwen   : qwen-rapid-aio-nsfw-v23 (ใช้เมื่อ checkpoint และ Qwen node พร้อมบน ComfyUI)
เปิดพอร์ต HTTP $IMAGE_PORT ใน Pod ด้วย
==============================================================
TXT
chmod 600 "$OUT"
echo; cat "$OUT"; echo "(ดูใหม่ด้วย: cat $OUT)"
