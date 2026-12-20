#!/usr/bin/env bash
main() (
set -Eeuo pipefail
umask 077
root=/workspace/runpod/vision-friend
port="${VISION_PORT:-8000}"
[[ "$port" =~ ^[0-9]+$ ]] && (( port >= 1024 && port <= 65535 )) || exit 2
mountpoint -q /workspace || { echo "Attach persistent /workspace volume"; exit 1; }
nvidia-smi
mkdir -p "$root/models"
exec 9>"$root/install.lock"
flock -n 9 || exit 1
export OLLAMA_MODELS="$root/models"
export OLLAMA_HOST="127.0.0.1:$port"
export OLLAMA_KEEP_ALIVE=10m OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_CONTEXT_LENGTH=16384
if ! command -v ollama >/dev/null; then
  curl -fsSL --retry 3 https://ollama.com/install.sh -o "$root/install-ollama.sh"
  bash "$root/install-ollama.sh" 9>&-
fi
# Exclusive AI takeover on this dedicated Pod. Keep persistent files.
command -v ss >/dev/null
if command -v supervisorctl >/dev/null; then
  timeout 10 supervisorctl stop nginx >/dev/null 2>&1 || true
fi
if command -v service >/dev/null; then
  timeout 15 service ollama stop >/dev/null 2>&1 || true
fi
python3 - "$port" <<'PY'
import os, re, signal, subprocess, sys, time
from pathlib import Path
port=int(sys.argv[1])
protected={1,os.getpid()}
p=os.getppid()
while p>1 and p not in protected:
    protected.add(p)
    try: p=int(Path(f"/proc/{p}/stat").read_text().rsplit(")",1)[1].split()[1])
    except (OSError,ValueError,IndexError): break
def targets():
    found=set()
    for p in Path("/proc").iterdir():
        if not p.name.isdigit(): continue
        try:
            args=(p/"cmdline").read_bytes().split(b"\\0")
            exe=os.path.basename(args[0])
            if (exe==b"ollama" and any(a in (b"serve",b"runner") for a in args[1:])) or any(a.endswith((b"/ComfyUI/main.py",b"/runpod/bridge/main.py")) for a in args):
                found.add(int(p.name))
        except OSError: pass
    for n in {port,8000,8001}:
        out=subprocess.check_output(["ss","-H","-lntp",f"sport = :{n}"],text=True)
        found.update(int(x) for x in re.findall(r"pid=(\d+)",out))
    return found-protected
for attempt in range(15):
    pids=targets()
    if not pids: break
    for pid in pids:
        try:
            print("Stopping conflicting AI/port process",pid,flush=True)
            os.kill(pid,signal.SIGTERM if attempt==0 else signal.SIGKILL)
        except ProcessLookupError: pass
    time.sleep(2)
if targets(): raise SystemExit("Conflicting processes keep restarting")
import socket
with socket.socket() as s: s.bind(("0.0.0.0",port))
PY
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
echo "Model: wut-friend"
echo "API: http://127.0.0.1:$port/v1"
echo "Use an authenticated proxy for remote access. If port is occupied, stop the old service or set VISION_PORT."
)
main "$@"
