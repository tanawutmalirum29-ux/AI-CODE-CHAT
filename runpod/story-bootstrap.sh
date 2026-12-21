#!/usr/bin/env bash
legacy() (
  set -Eeuo pipefail
  local tmp
  tmp="$(mktemp /tmp/aicc.XXXXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  export AICC_MODEL="${1:?Specify 14B or 32B}" AICC_REF="main"
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$AICC_REF/runpod/install.sh" -o "$tmp"
  bash "$tmp"
)
if [[ -z "${AICC_HOME:-}" ]]; then legacy "$@"; exit $?; fi
main() (
set -Eeuo pipefail
umask 077
size="${1:?Specify 32B or 14B}"
case "$size" in 32B|14B) ;; *) exit 2;; esac
root=$AICC_LOCAL_ROOT/runpod/story
port="${STORY_PORT:-8000}"
[[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && (( port >= 1024 && port <= 65535 && port != 8001 )) || exit 2
nvidia-smi
mkdir -p "$root/models" "$root/bin"
export OLLAMA_MODELS="$root/models"
public_port="$port"
[[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || { echo 'Run inside your RunPod'; exit 1; }
port="$(python3 - "$public_port" <<'PYPORT'
import socket, sys
while True:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        number = listener.getsockname()[1]
        if number != int(sys.argv[1]):
            print(number)
            break
PYPORT
)"
export OLLAMA_HOST="127.0.0.1:$port"
export OLLAMA_KEEP_ALIVE=10m
export OLLAMA_NUM_PARALLEL=1
export OLLAMA_MAX_LOADED_MODELS=1
export OLLAMA_CONTEXT_LENGTH=8192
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
nohup ollama serve >"$root/server.log" 2>&1 </dev/null 9>&- &
echo $! > "$root/server.pid"
for i in {1..60}; do
  curl -fsS "http://127.0.0.1:$port/api/tags" >/dev/null && break
  sleep 1
done
curl -fsS "http://127.0.0.1:$port/api/tags" >/dev/null
export OLLAMA_HOST="127.0.0.1:$port"
model="hf.co/mradermacher/Qwen3-${size}-abliterated-GGUF:Q4_K_M"
python3 - "$port" "$model" <<'PY'
import json,sys,urllib.request
port,model=sys.argv[1:]
body=json.dumps({"model":model,"prompt":"Reply with OK.","stream":False,"options":{"num_predict":16}}).encode()
req=urllib.request.Request(f"http://127.0.0.1:{port}/api/generate",data=body,headers={"Content-Type":"application/json"})
with urllib.request.urlopen(req,timeout=600) as r:
    result=json.load(r)
    if not result.get("done") or result.get("error"): raise RuntimeError(result)
if not (result.get("response") or result.get("thinking")): raise RuntimeError("Empty inference")
PY
handoff_api
  bash "$AICC_HOME/pair-chat.sh" "$public_port" "$port" "$model" 9>&-
)
main "$@"
