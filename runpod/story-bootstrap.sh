#!/usr/bin/env bash
main() {
set -Eeuo pipefail
umask 077
size="${1:?Specify 32B or 14B}"
case "$size" in 32B|14B) ;; *) return 2;; esac
root=/workspace/runpod/story
port="${STORY_PORT:-8000}"
[[ "$port" =~ ^[0-9]+$ && "$port" != 8001 ]] || return 2
mountpoint -q /workspace || { echo "Attach persistent /workspace volume"; return 1; }
nvidia-smi
mkdir -p "$root/models" "$root/bin"
exec 9>"$root/install.lock"
flock -n 9 || return 1
export OLLAMA_MODELS="$root/models"
export OLLAMA_HOST="0.0.0.0:$port"
export OLLAMA_KEEP_ALIVE=10m
export OLLAMA_NUM_PARALLEL=1
export OLLAMA_MAX_LOADED_MODELS=1
export OLLAMA_CONTEXT_LENGTH=8192
if ! command -v ollama >/dev/null; then
  curl -fsSL --retry 3 https://ollama.com/install.sh -o "$root/install-ollama.sh"
  bash "$root/install-ollama.sh" 9>&-
fi
# Stop only the story server previously started by this installer.
if [[ -f "$root/server.pid" ]]; then
  pid="$(cat "$root/server.pid")"
  if [[ "$pid" =~ ^[0-9]+$ && -r "/proc/$pid/cmdline" ]] && tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q 'ollama serve' && grep -azFxq "OLLAMA_MODELS=$root/models" "/proc/$pid/environ"; then
    kill "$pid" || true
    for i in {1..30}; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  fi
fi
python3 - "$port" <<'PY'
import socket,sys
with socket.socket() as s:
    s.bind(("0.0.0.0",int(sys.argv[1])))
PY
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
echo "OpenAI-compatible API: http://127.0.0.1:$port/v1"
echo "Keep this port private or use an authenticated proxy."
}
main "$@"
