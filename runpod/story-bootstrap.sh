#!/usr/bin/env bash
legacy() (
  set -Eeuo pipefail
  local tmp
  tmp="$(mktemp /tmp/aicc.XXXXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  export AICC_REF="main"
  local arg
  export AICC_MODEL=""
  for arg in "$@"; do
    case "$arg" in 14|14B|32|32B) AICC_MODEL="$arg" ;; esac
  done
  [[ -n "$AICC_MODEL" ]] || { echo 'Specify 14B or 32B' >&2; exit 2; }
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$AICC_REF/runpod/install.sh" -o "$tmp"
  bash "$tmp" "$@"
)
if [[ -z "${AICC_HOME:-}" ]]; then legacy "$@"; exit $?; fi
main() (
set -Eeuo pipefail
umask 077
size="${1:?Specify 32B or 14B}"
case "$size" in 32B|14B) ;; *) exit 2;; esac
root=$AICC_LOCAL_ROOT/runpod/story
public_port="$AICC_PUBLIC_PORT"
port="$AICC_OLLAMA_PORT"
nvidia-smi
mkdir -p "$root/models"
export OLLAMA_MODELS="$root/models"
export OLLAMA_HOST="127.0.0.1:$port"
export OLLAMA_KEEP_ALIVE=10m
export OLLAMA_NUM_PARALLEL=1
export OLLAMA_MAX_LOADED_MODELS=1
unset OLLAMA_CONTEXT_LENGTH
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
model="hf.co/mradermacher/Qwen3-${size}-abliterated-GGUF:Q4_K_M"
start_ollama "$root" "$model"
if [[ "${AICC_TEST_INFERENCE:-0}" == 1 ]]; then
  python3 "$AICC_HOME/verify_ollama.py" "$port" "$model"
fi
handoff_api
bash "$AICC_HOME/pair-chat.sh" "$public_port" "$port" "$model" 9>&-
)
main "$@"
