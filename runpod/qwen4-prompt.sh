#!/usr/bin/env bash
# Multimodal prompt assistant with a verified base vision projector.
set -Eeuo pipefail
umask 077
cd "$AICC_HOME"
if [[ -n "${AICC_REMOVE:-}" ]]; then
  echo 'ชุด qwen4 ไม่รองรับ AICC_REMOVE ร่วมกัน' >&2
  exit 2
fi
if [[ "${AICC_PLAN:-0}" == 1 ]]; then
  exec python3 prepare.py --plan
fi
[[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || { echo 'ไม่พบ RUNPOD_POD_ID' >&2; exit 1; }
for cmd in nvidia-smi nvcc cmake g++ make python3 sha256sum ss timeout curl git; do
  command -v "$cmd" >/dev/null || { echo "ต้องใช้ CUDA development template ที่มี $cmd" >&2; exit 1; }
done
[[ "$(uname -m)" == x86_64 ]] || { echo 'ต้องใช้ Linux x86-64' >&2; exit 1; }
echo "มะลิ · Qwen4 Prompt (qwen4-prompt) • สนทนา เขียนพรอมป์ และอ่านภาพ"
root="$AICC_LOCAL_ROOT/runpod/qwen4-prompt"
pids="$AICC_LOCAL_ROOT/runpod/pids"
mkdir -p "$root/models" "$pids"
[[ "$(realpath "$root")" == "$root" && "$(realpath "$root/models")" == "$root/models" ]] || exit 1
# Require a single suitably sized GPU; let llama.cpp fit the context to available VRAM.
read -r vram arch < <(nvidia-smi -i 0 --query-gpu=memory.total,compute_cap --format=csv,noheader,nounits | tr -d ',.')
[[ "$vram" =~ ^[0-9]+$ && "$arch" =~ ^[0-9]+$ ]] || exit 1
(( vram >= 45000 )) || { echo "มะลิพบ VRAM $vram MiB ต้องมีอย่างน้อย 45000 MiB" >&2; exit 1; }
if [[ "${1:-}" != --duo ]]; then
  python3 prepare.py --probe
  # Keep the same one-service-per-Pod behavior and reuse the existing authenticated gateway.
  python3 "$AICC_HOME/chat-takeover.py"
  bash "$AICC_HOME/stop.sh" all
  port="$(python3 "$AICC_HOME/pod_ports.py")"
  export AICC_PUBLIC_PORT="$port"
  read -r AICC_COMFY_PORT AICC_OLLAMA_PORT < <(python3 "$AICC_HOME/pod_ports.py" --private)
  export AICC_COMFY_PORT AICC_OLLAMA_PORT
  python3 -u prepare.py "$port"
  unset RUNPOD_API_KEY AICC_RUNPOD_READ_KEY HF_TOKEN HUGGING_FACE_HUB_TOKEN
  source "$AICC_HOME/model-env.sh"
fi
mapfile -t files < <(python3 -c 'import storage; from pathlib import Path; import os; print(*(storage.model_path(Path(os.environ["AICC_LOCAL_ROOT"]), a) for a in storage.catalog()["qwen4"]), sep="\n")')
[[ "${#files[@]}" == 4 ]] || exit 1
first="${files[0]}" lora="${files[2]}" mmproj="${files[3]}"
source "$AICC_HOME/runtime-cache.sh"
src="$root/llama-b13005"
build="$root/build-b13005-$arch"
recipe="b13005-0a06981-cuda-arch=$arch-native=off-no-ui-no-tests-no-examples-no-openssl-v1"
if [[ ! -e "$build/bin" ]]; then
  runtime_restore llama-qwen4 "$build/bin" "$recipe" || true
fi
if [[ ! -x "$build/bin/llama-server" ]] || ! "$build/bin/llama-server" --version >/dev/null 2>&1; then
  if [[ ! -d "$src/.git" ]]; then
    git clone --depth=1 --branch b13005 https://github.com/ggml-org/llama.cpp.git "$src"
  fi
  [[ "$(git -C "$src" rev-parse --short=7 HEAD)" == 0a06981 ]] || { echo 'llama.cpp version mismatch' >&2; exit 1; }
  cmake -S "$src" -B "$build" -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="$arch" -DGGML_NATIVE=OFF \
    -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_OPENSSL=OFF
  jobs="${AICC_BUILD_JOBS:-3}"
  if [[ "${1:-}" == --duo && -z "${AICC_BUILD_JOBS:-}" ]]; then
    jobs="$(python3 -c 'from bridge.resource_manager import memory_info, GIB; print(max(1, min(3, (memory_info()["availableBytes"] or 0) // (8 * GIB))))')"
  fi
  cmake --build "$build" --target llama-server -j "$jobs"
  printf '%s\n' "$recipe" > "$build/bin/.aicc-recipe"
fi
"$build/bin/llama-server" --version >/dev/null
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
  python3 "$AICC_HOME/port_cleanup.py" "$local_port"
  nohup "$build/bin/llama-server" --host 127.0.0.1 --port "$local_port" --no-ui --jinja --parallel 1 \
    --model "$first" --lora "$lora" --mmproj "$mmproj" --alias "$model" --n-gpu-layers all "${args[@]}" \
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
if [[ -f "$build/bin/.aicc-recipe" && "$(<"$build/bin/.aicc-recipe")" == "$recipe" ]]; then
  runtime_save llama-qwen4 "$build/bin" "$recipe"
fi
if [[ "${1:-}" == --duo ]]; then
  stop_attempt
  rm -f "$pids/qwen4-model.pid"
  # The combined bridge owns every subsequent start and stop of this model.
  printf '%s %s\n' "$arch" "$target" > "$root/duo-fit"
  trap - ERR
  echo 'ทดสอบมะลิผ่านแล้ว คืน VRAM ก่อนเริ่มพู่กัน'
  exit 0
fi
export AICC_QWEN4_VISION=1
bash "$AICC_HOME/pair-chat.sh" "$port" "$local_port" "$model" 9>&-
trap - ERR
python3 prepare.py --ready
if [[ "${AICC_SHARE:-0}" == 1 ]]; then exec bash "$AICC_HOME/start-share.sh" qwen4 "$port"; fi
"$AICC_LOCAL_ROOT/runpod/chat-gateway/venv/bin/python" "$AICC_HOME/bridge/pod_pair.py" "$port" chat
echo "MODEL READY ($model) • เปิดไฟล์ RunPod-$port.png เพื่อเชื่อมต่อ"
