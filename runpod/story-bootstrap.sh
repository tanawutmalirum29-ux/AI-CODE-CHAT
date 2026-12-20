#!/usr/bin/env bash
main() (
set -Eeuo pipefail
umask 077
size="${1:?Specify 32B or 14B}"
case "$size" in 32B|14B) ;; *) exit 2;; esac
root=/workspace/runpod/story
port="${STORY_PORT:-8000}"
[[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && (( port >= 1024 && port <= 65535 && port != 8001 )) || exit 2
mountpoint -q /workspace || { echo "Attach persistent /workspace volume"; exit 1; }
nvidia-smi
mkdir -p "$root/models" "$root/bin"
exec 9>/workspace/runpod/bootstrap.lock
flock -n 9 || { echo "Another RunPod installer is running"; exit 1; }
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
helper="$(mktemp)"
trap 'rm -f "$helper"' EXIT
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/chat-takeover.py -o "$helper"
if ! command -v ollama >/dev/null; then
  curl -fsSL --retry 3 https://ollama.com/install.sh -o "$root/install-ollama.sh"
  bash "$root/install-ollama.sh" 9>&-
fi
python3 "$helper" "$public_port" 9>&-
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
ollama pull "$model"
python3 - "$port" "$model" <<'PY'
import json,sys,urllib.request
port,model=sys.argv[1:]
body=json.dumps({"model":model,"prompt":"Reply with OK.","stream":False,"options":{"num_predict":16}}).encode()
req=urllib.request.Request(f"http://127.0.0.1:{port}/api/generate",data=body,headers={"Content-Type":"application/json"})
with urllib.request.urlopen(req,timeout=600) as r:
    result=json.load(r)
    if not result.get("done") or result.get("error"): raise RuntimeError(result)
print("MODEL READY:",model)
PY
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/pair-chat.sh -o "$helper"
bash "$helper" "$public_port" "$port" "$model" 9>&-
)
main "$@"
