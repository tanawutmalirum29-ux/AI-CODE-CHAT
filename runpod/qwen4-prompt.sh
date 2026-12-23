#!/usr/bin/env bash
# Multimodal prompt assistant with a verified base vision projector.
set -Eeuo pipefail
umask 077
cd "$AICC_HOME"
if [[ -n "${AICC_REMOVE:-}" ]]; then
  echo 'ชุด qwen4 ใช้ดิสก์ใน Pod แยกต่างหาก ไม่รองรับ AICC_REMOVE ร่วมกัน' >&2
  exit 2
fi
if [[ "${AICC_PLAN:-0}" == 1 ]]; then
  echo 'Qwen4 Prompt: v6 AD-IQ3_S (2 shards) + Repair LoRA; CUDA dev, 48 GB VRAM, 64 GB disk; local disk only'
  exit 0
fi
[[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || { echo 'ไม่พบ RUNPOD_POD_ID' >&2; exit 1; }
for cmd in nvidia-smi nvcc cmake g++ make python3 sha256sum ss timeout curl git; do
  command -v "$cmd" >/dev/null || { echo "ต้องใช้ CUDA development template ที่มี $cmd" >&2; exit 1; }
done
[[ "$(uname -m)" == x86_64 ]] || { echo 'ต้องใช้ Linux x86-64' >&2; exit 1; }
root="$AICC_LOCAL_ROOT/runpod/qwen4-prompt"
pids="$AICC_LOCAL_ROOT/runpod/pids"
mkdir -p "$root/models" "$pids"
[[ "$(realpath "$root")" == "$root" && "$(realpath "$root/models")" == "$root/models" ]] || exit 1
# Require a single suitably sized GPU; let llama.cpp fit the context to available VRAM.
read -r vram arch < <(nvidia-smi -i 0 --query-gpu=memory.total,compute_cap --format=csv,noheader,nounits | tr -d ',.')
[[ "$vram" =~ ^[0-9]+$ && "$arch" =~ ^[0-9]+$ ]] || exit 1
(( vram >= 45000 )) || { echo 'แนะนำ GPU 48 GB ขึ้นไป' >&2; exit 1; }
prefix=Qwen4-35B-A3B-Uncensored
first="$prefix-AD-IQ3_S-00001-of-00002.gguf"
second="$prefix-AD-IQ3_S-00002-of-00002.gguf"
lora="$prefix-Repair-LoRA.gguf"
mmproj=mmproj-Qwen4-35B-A3B-F16.gguf
repo=https://huggingface.co/AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF/resolve
# Check actual SHA256 before reusing a completed file. Download to a partial file.
download() {
  local file="$1" revision="$2" digest="$3" dest="$root/models/$1"
  [[ ! -L "$dest" && ! -L "$dest.part" ]] || exit 1
  if [[ -f "$dest" ]] && printf '%s  %s\n' "$digest" "$dest" | sha256sum -c --status; then
    echo "Verified cache: $file"
    return
  fi
  echo "Downloading $file"
  curl -fL --retry 3 --connect-timeout 30 -o "$dest.part" "$repo/$revision/$file"
  printf '%s  %s\n' "$digest" "$dest.part" | sha256sum -c -
  mv -f -- "$dest.part" "$dest"
}
# Keep the same one-service-per-Pod behavior and reuse the existing authenticated gateway.
python3 "$AICC_HOME/chat-takeover.py"
bash "$AICC_HOME/stop.sh" all
port="$(python3 "$AICC_HOME/pod_ports.py")"
export AICC_PUBLIC_PORT="$port"
unset RUNPOD_API_KEY HF_TOKEN HUGGING_FACE_HUB_TOKEN
read -r AICC_COMFY_PORT AICC_OLLAMA_PORT < <(python3 "$AICC_HOME/pod_ports.py" --private)
export AICC_COMFY_PORT AICC_OLLAMA_PORT
rm -f -- "$AICC_STATUS"
# Reserve 36 GB for the weights, plus 12 GB for the build and runtime.
free="$(df -PB1 "$root" | awk 'END {print $4}')"
cached=0
for name in "$first" "$second" "$lora" "$mmproj"; do
  if [[ -f "$root/models/$name" && ! -L "$root/models/$name" ]]; then
    cached=$((cached + $(stat -c %s "$root/models/$name")))
  fi
done
(( free + cached >= 49000000000 )) || { echo 'พื้นที่ดิสก์ไม่พอ (แนะนำ Container Disk 64 GB)' >&2; exit 1; }
download "$first" v6 62aff77b4b3e26b23c6e1e50c3e9eb6f185585a4b9d5f2361789377de966d0dc
download "$second" v6 49b857ad091ade192fedea77effbb613853803ec78cfef2a021d0502106ad089
download "$lora" main 3b7dcd443e382f838a2e39a8a20d499bee2adf2f1095d1e99e263975618fb1ae
download "$mmproj" v6 2cbab98319622627295d8bc182e79e504e5417c868633119fe1c0037561f1855
src="$root/llama-b13005"
build="$root/build-b13005-$arch"
if [[ ! -d "$src/.git" ]]; then
  git clone --depth=1 --branch b13005 https://github.com/ggml-org/llama.cpp.git "$src"
fi
[[ "$(git -C "$src" rev-parse --short=7 HEAD)" == 0a06981 ]] || { echo 'llama.cpp version mismatch' >&2; exit 1; }
# The build directory is scoped to the verified llama.cpp revision and CUDA architecture.
if [[ ! -x "$build/bin/llama-server" ]] || ! "$build/bin/llama-server" --version >/dev/null 2>&1; then
  cmake -S "$src" -B "$build" -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="$arch" \
    -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_OPENSSL=OFF
  cmake --build "$build" --target llama-server -j "${AICC_BUILD_JOBS:-3}"
fi
export CUDA_VISIBLE_DEVICES=0
model=qwen4-prompt
local_port="$AICC_OLLAMA_PORT"
trap 'bash "$AICC_HOME/stop.sh" all || true' ERR
# Leave --ctx-size unset in auto mode: passing 0 explicitly disables context
# reduction in b13005. Keep all layers on GPU and reserve room for LoRA/runtime.
unset LLAMA_ARG_CTX_SIZE LLAMA_ARG_N_GPU_LAYERS LLAMA_ARG_FIT LLAMA_ARG_FIT_CTX LLAMA_ARG_FIT_TARGET
stop_attempt() {
  kill -TERM "$pid" 2>/dev/null || true
  for ((j=0; j<20; j++)); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  kill -KILL "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
probe_context() {
python3 - "$local_port" "$model" <<'PY'
import base64, json, re, struct, sys, urllib.request, zlib
port, model = sys.argv[1:]
with urllib.request.urlopen(f"http://127.0.0.1:{port}/props", timeout=10) as response:
    context = json.load(response)["default_generation_settings"]["n_ctx"]
if not isinstance(context, int) or context < 4096:
    raise SystemExit("Invalid runtime context")
body = {"model": model, "messages": [{"role": "user", "content": "Write only a short image prompt of a red apple on a wooden table."}], "max_tokens": 256, "temperature": 0.2, "chat_template_kwargs": {"enable_thinking": False}}
req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=180) as response:
    content = json.load(response)["choices"][0]["message"].get("content")
if not isinstance(content, str) or not content.strip():
    raise SystemExit("Qwen4 inference returned no text")
print(f"Qwen4 text inference OK; context={context} tokens")
# Two distinct generated PNGs with identical questions verify visual grounding,
# not merely HTTP acceptance. No external images or dependencies are required.
def chunk(kind, payload):
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload) & 0xffffffff)

for expected, rgb in (("red", (255, 0, 0)), ("blue", (0, 0, 255))):
    side = 224
    raw = (b"\x00" + bytes(rgb) * side) * side
    png = (b"\x89PNG\r\n\x1a\n" +
           chunk(b"IHDR", struct.pack(">IIBBBBB", side, side, 8, 2, 0, 0, 0)) +
           chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
    body["messages"] = [{"role": "user", "content": [
        {"type": "text", "text": "What is the dominant color in this image? Answer with a single English color word."},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(png).decode("ascii")}}
    ]}]
    body["temperature"] = 0
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=180) as response:
        answer = json.load(response)["choices"][0]["message"].get("content") or ""
    colors = set(re.findall(r"\b(?:red|blue)\b", answer.lower()))
    if colors != {expected}:
        raise SystemExit(f"Qwen4 vision test failed: expected {expected}, got {answer[:120]!r}")
print("Qwen4 VISION OK (red/blue image tests)")
PY
}
selected=0
for context in auto reserve3072 reserve4096 reserve6144 reserve8192; do
  target="${context#reserve}"
  if [[ "$context" == auto ]]; then target=2048; fi
  args=(--fit on --fit-target "$target" --fit-ctx 4096)
  echo "Qwen4: testing context $context (VRAM fitting)"
  nohup "$build/bin/llama-server" --host 127.0.0.1 --port "$local_port" --no-ui --jinja --parallel 1 \
    --model "$root/models/$first" --lora "$root/models/$lora" --mmproj "$root/models/$mmproj" --alias "$model" --n-gpu-layers all "${args[@]}" \
    >"$root/llama-$context.log" 2>&1 </dev/null &
  pid=$!
  echo "$pid" > "$pids/qwen4-model.pid"
  ln -sfn "llama-$context.log" "$root/llama.log"
  ready=0
  for ((i=0; i<300; i++)); do
    kill -0 "$pid" 2>/dev/null || break
    if curl -fs --max-time 2 "http://127.0.0.1:$local_port/health" >/dev/null; then ready=1; break; fi
    sleep 2
  done
  if (( ready == 1 )) && probe_context; then
    free_mib="$(nvidia-smi -i 0 --query-gpu=memory.free --format=csv,noheader,nounits | tr -d '[:space:]')"
    if [[ "$free_mib" =~ ^[0-9]+$ ]] && (( free_mib >= 1024 )); then
      selected=1
      echo "Qwen4 context verified; free VRAM: $free_mib MiB"
      break
    fi
  fi
  echo "Context $context did not pass startup/inference/VRAM check; trying fallback" >&2
  stop_attempt
done
(( selected == 1 )) || { echo "No safe context found; inspect $root/llama.log" >&2; exit 1; }
export AICC_QWEN4_VISION=1
bash "$AICC_HOME/pair-chat.sh" "$port" "$local_port" "$model" 9>&-
"$AICC_LOCAL_ROOT/runpod/chat-gateway/venv/bin/python" "$AICC_HOME/bridge/pod_pair.py" "$port" chat
trap - ERR
echo "MODEL READY ($model) • เปิดไฟล์ RunPod-$port.png เพื่อเชื่อมต่อ"
