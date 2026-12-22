#!/usr/bin/env bash
legacy() (
  set -Eeuo pipefail
  local tmp
  tmp="$(mktemp /tmp/aicc.XXXXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  export AICC_MODEL="vl" AICC_REF="main"
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$AICC_REF/runpod/install.sh" -o "$tmp"
  bash "$tmp"
)
if [[ -z "${AICC_HOME:-}" ]]; then legacy "$@"; exit $?; fi
main() (
set -Eeuo pipefail
umask 077
root=$AICC_LOCAL_ROOT/runpod/vision-friend
combo=0
if [[ "${1:-}" == "--combo" ]]; then combo=1; fi
public_port="$AICC_PUBLIC_PORT"
port="$AICC_OLLAMA_PORT"
nvidia-smi
mkdir -p "$root/models"
export OLLAMA_MODELS="$root/models"
export OLLAMA_HOST="127.0.0.1:$port"
export OLLAMA_KEEP_ALIVE=10m OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_CONTEXT_LENGTH=16384
if (( combo )); then export OLLAMA_KEEP_ALIVE=0; fi
for cmd in python3 ss curl nvidia-smi; do
  command -v "$cmd" >/dev/null || { echo "Missing $cmd"; exit 1; }
done
source "$AICC_HOME/monitor.sh"
monitor_install "${AICC_PUBLIC_PORT}"
export OLLAMA_NOPRUNE=true
if ! command -v ollama >/dev/null; then
  curl -fsSL --retry 3 https://ollama.com/install.sh -o "$root/install-ollama.sh"
  bash "$root/install-ollama.sh" 9>&-
fi
nvidia-smi
start_ollama "$root"
cat > "$root/Modelfile" <<'MODEL'
FROM huihui_ai/qwen3.5-abliterated:35b-a3b
PARAMETER temperature 0.3
PARAMETER top_p 0.9
PARAMETER num_ctx 16384
SYSTEM """คุณเป็น AI คู่สนทนาของวุฒิ พูดภาษาไทยเป็นกันเองเหมือนเพื่อน ตอบตามคำสั่งและรูปแบบที่ผู้ใช้ระบุอย่างตรงประเด็น ไม่สาธยายเกินจำเป็น วิเคราะห์ข้อความและภาพตามหลักฐาน ไม่แต่งข้อมูล และบอกเมื่อไม่แน่ใจ"""
MODEL
ollama create wut-friend -f "$root/Modelfile"
if [[ "${AICC_TEST_INFERENCE:-0}" == 1 ]]; then
  python3 "$AICC_HOME/verify_ollama.py" "$port" wut-friend
  if (( combo )); then ollama stop wut-friend; fi
else
  python3 "$AICC_HOME/verify_ollama.py" "$port" wut-friend --metadata
fi
handoff_api
echo "Model: wut-friend"
if (( ! combo )); then
  bash "$AICC_HOME/pair-chat.sh" "$public_port" "$port" wut-friend 9>&-
fi
)
main "$@"
