#!/usr/bin/env bash
main() (
set -Eeuo pipefail
umask 077
root=/workspace/runpod/vision-friend
port="${VISION_PORT:-8000}"
combo=0
if [[ "${1:-}" == "--combo" ]]; then combo=1; port=8000; fi
[[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && (( port >= 1024 && port <= 65535 && port != 8001 )) || exit 2
mountpoint -q /workspace || { echo "Attach persistent /workspace volume"; exit 1; }
nvidia-smi
mkdir -p "$root/models"
if (( ! combo )); then
  exec 9>/workspace/runpod/bootstrap.lock
  flock -n 9 || { echo "Another RunPod installer is running"; exit 1; }
fi
export OLLAMA_MODELS="$root/models"
public_port="$port"
if (( ! ${combo:-0} )); then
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
fi
export OLLAMA_HOST="127.0.0.1:$port"
export OLLAMA_KEEP_ALIVE=10m OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_CONTEXT_LENGTH=16384
if (( combo )); then export OLLAMA_KEEP_ALIVE=0; fi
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
if (( ! combo )); then python3 "$helper" "$public_port" 9>&-; fi
nvidia-smi
nohup ollama serve >"$root/server.log" 2>&1 </dev/null 9>&- &
echo $! > "$root/server.pid"
for i in {1..60}; do
  curl -fsS "http://127.0.0.1:$port/api/tags" >/dev/null && break
  sleep 1
done
curl -fsS "http://127.0.0.1:$port/api/tags" >/dev/null
base=huihui_ai/qwen3-vl-abliterated:8b-instruct
ollama pull "$base"
cat > "$root/Modelfile" <<'MODEL'
FROM huihui_ai/qwen3-vl-abliterated:8b-instruct
PARAMETER temperature 0.8
PARAMETER top_p 0.9
PARAMETER num_ctx 16384
SYSTEM """คุณเป็น AI คู่สนทนาของวุฒิ พูดภาษาไทยเป็นกันเองเหมือนเพื่อน ตอบตรงประเด็น วิเคราะห์ข้อความและภาพตามหลักฐาน ไม่แต่งข้อมูล และบอกเมื่อไม่แน่ใจ"""
MODEL
ollama create wut-friend -f "$root/Modelfile"
python3 - "$port" <<'PY'
import json,sys,urllib.request,base64,struct,zlib
port=sys.argv[1]
def call(path,body):
    req=urllib.request.Request(f"http://127.0.0.1:{port}{path}",data=json.dumps(body).encode(),headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req,timeout=600) as r: return json.load(r)
info=call("/api/show",{"model":"wut-friend"})
if "vision" not in info.get("capabilities",[]): raise RuntimeError("Vision capability missing")
def chunk(t,d): return struct.pack(">I",len(d))+t+d+struct.pack(">I",zlib.crc32(t+d)&0xffffffff)
png=b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",64,64,8,2,0,0,0))+chunk(b"IDAT",zlib.compress((b"\x00"+b"\xff\x00\x00"*64)*64))+chunk(b"IEND",b"")
for message in [{"role":"user","content":"สวัสดี แนะนำตัวสั้นๆ"},{"role":"user","content":"What color is this image?","images":[base64.b64encode(png).decode()]}]:
    result=call("/api/chat",{"model":"wut-friend","messages":[message],"stream":False,"options":{"num_predict":128}})
    if not result.get("done") or not result.get("message",{}).get("content"): raise RuntimeError(result)
    print(result["message"]["content"])
print("TEXT AND IMAGE REQUESTS COMPLETED; review answers for accuracy.")
PY
if (( combo )); then
  ollama stop wut-friend
  echo "VL ready; model unloaded until requested by the shared Bridge"
fi
echo "Model: wut-friend"
if (( ! ${combo:-0} )); then
  curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/pair-chat.sh -o "$helper"
  bash "$helper" "$public_port" "$port" wut-friend 9>&-
fi
)
main "$@"
