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
# Validate before stopping services or fetching any weights.
options="$(python3 bridge/mali_config.py)"
mapfile -t args <<< "$options"
context="${args[1]}"
read -r vram arch driver < <(nvidia-smi -i 0 --query-gpu=memory.total,compute_cap,driver_version --format=csv,noheader,nounits | tr -d ',.')
[[ "$vram" =~ ^[0-9]+$ && "$arch" =~ ^[0-9]+$ ]] || exit 1
(( vram >= 45000 )) || { echo "มะลิพบ VRAM $vram MiB ต้องมีอย่างน้อย 45000 MiB" >&2; exit 1; }
if [[ "${1:-}" != --duo ]]; then
  python3 prepare.py --probe
  # Keep the same one-service-per-Pod behavior and reuse the existing authenticated gateway.
  begin_gpu_handoff
  bash "$AICC_HOME/stop.sh" all
  python3 "$AICC_HOME/chat-takeover.py"
  end_gpu_handoff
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
if [[ "${AICC_RUNTIME_CACHE:-}" == refresh && -d "$build" ]]; then
  mv "$build" "$build.previous.$(date +%s%N)"
fi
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
# Use the exact same offload and context settings on every wake.
unset LLAMA_ARG_CPU_MOE LLAMA_ARG_N_CPU_MOE LLAMA_ARG_OVERRIDE_TENSOR LLAMA_ARG_MOE_CACHE_MIB LLAMA_ARG_DEVICE
unset LLAMA_ARG_LAZY_MODE LLAMA_ARG_LOAD_MODE LLAMA_ARG_KV_OFFLOAD LLAMA_ARG_MMPROJ_OFFLOAD LLAMA_ARG_N_CPU_FFN
unset LLAMA_ARG_CACHE_IDLE_SLOTS LLAMA_ARG_CACHE_RAM LLAMA_ARG_MAIN_GPU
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
python3 - "$local_port" "$model" "$context" "$root/llama.log" <<'PY'
import base64, json, re, struct, sys, urllib.request, zlib
from bridge.mali_config import check_context, log_summary, check_offload
port, model, requested, path = sys.argv[1:]
with urllib.request.urlopen(f"http://127.0.0.1:{port}/props", timeout=10) as response:
    context = json.load(response)["default_generation_settings"]["n_ctx"]
with urllib.request.urlopen(f"http://127.0.0.1:{port}/v1/models", timeout=10) as response:
    meta = next(row["meta"] for row in json.load(response)["data"] if row["id"] == model)
check_context(int(requested), context, meta)
summary = log_summary(path)
print("Qwen4 runtime", json.dumps(summary))
try:
    check_offload(summary)
except ValueError as exc:
    raise SystemExit(str(exc)) from None
print("มะลิใช้ VRAM สำหรับตาราง PLE และ token embedding แล้ว ปิดการอ่านแถวจากไฟล์ระหว่างตอบ")
if summary.get("unusedUnknown"):
    print("ตรวจชื่อ unused tensor ใน llama.log ก่อนสรุปว่าเป็น MTP", file=sys.stderr)
body = {"model": model, "messages": [{"role": "user", "content": "Write only a short image prompt of a red apple on a wooden table."}], "max_tokens": 256, "temperature": 0.2, "chat_template_kwargs": {"enable_thinking": False}}
req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=90) as response:
    result = json.load(response)
    content = result["choices"][0]["message"].get("content")
    print("Qwen4 probe timings", result.get("timings"))
if not isinstance(content, str) or not content.strip():
    raise SystemExit("Qwen4 inference returned no text")
print(f"Qwen4 text inference OK; context={context} tokens")
import os
if os.getenv("AICC_VISION_PROOF") == "1":
    sys.exit(0)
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
    with urllib.request.urlopen(req, timeout=90) as response:
        answer = json.load(response)["choices"][0]["message"].get("content") or ""
    colors = set(re.findall(r"\b(?:red|blue)\b", answer.lower()))
    if colors != {expected}:
        raise SystemExit(f"Qwen4 vision test failed: expected {expected}, got {answer[:120]!r}")
print("Qwen4 VISION OK (red/blue image tests)")
PY
}
# Cache successful text and vision checks separately. Still validate the actual server at wake.
proof="$( { sha256sum "$build/bin/llama-server" bridge/mali_config.py qwen4-prompt.sh
            python3 -c 'import storage; print(*(a.sha256 for a in storage.catalog()["qwen4"]))'
            printf '%s\n' "$driver"
            printf '%s\n' "$recipe" "$context" "$vram"; } | sha256sum | cut -d' ' -f1 )"
tested="$root/verified-$proof"
export AICC_VISION_PROOF=0
if [[ "${1:-}" == --duo && "${AICC_TRACE_GPU:-}" != 1 && "${AICC_VERIFY_FULL:-}" != 1 && "${AICC_TEST_INFERENCE:-}" != 1 &&
      -f "$build/bin/.aicc-recipe" && "$(<"$build/bin/.aicc-recipe")" == "$recipe" &&
      "${AICC_RUNTIME_CACHE:-}" != refresh ]] &&
      { [[ -f "$tested/passed" ]] || runtime_restore mali-verified "$tested" "$proof"; } &&
      [[ -f "$tested/passed" && "$(<"$tested/passed")" == "$proof" ]]; then
  export AICC_VISION_PROOF=1
  echo "มะลิใช้ผลตรวจภาพเดิม ตรวจข้อความจริงและ slot ก่อนเริ่ม"
fi
if [[ "${1:-}" == --duo && "${AICC_TRACE_GPU:-}" == 1 ]]; then
  # Trace the isolated smoke test only. Never dump user prompts on later wakes.
  export GGML_SCHED_DEBUG=2
  args+=(--verbosity 5)
fi
selected=0
echo "Qwen4: testing context $context, GPU layers all"
python3 "$AICC_HOME/port_cleanup.py" "$local_port"
server=("$build/bin/llama-server" --host 127.0.0.1 --port "$local_port" --no-ui --jinja --parallel 1
  --model "$first" --lora "$lora" --mmproj "$mmproj" --alias "$model" "${args[@]}")
baseline="$(python3 "$AICC_HOME/bridge/gpu_control.py" 34816)"
loading_started=$(date +%s%N)
nohup "${server[@]}" >"$root/llama-$context.log" 2>&1 </dev/null &
pid=$!
echo "$pid" > "$pids/qwen4-model.pid"
ln -sfn "llama-$context.log" "$root/llama.log"
ready=0
deadline=$((SECONDS+240))
while ((SECONDS < deadline)); do
  kill -0 "$pid" 2>/dev/null || break
  if curl -fs --max-time 2 "http://127.0.0.1:$local_port/health" >/dev/null; then
    load_ms=$(( ( $(date +%s%N) - loading_started ) / 1000000 ))
    echo "[startup] โหลดมะลิถึง health ${load_ms} ms กำลังตรวจ inference และ slot"
    ready=1
    break
  fi
  sleep 2
done
if (( ready == 1 )) && probe_context &&
    curl -fsS --max-time 5 "http://127.0.0.1:$local_port/slots?fail_on_no_slot=1" |
    python3 -c 'import json,sys; rows=json.load(sys.stdin);sys.exit(not (len(rows)==1 and rows[0]["is_processing"] is False))'; then
  free_mib="$(nvidia-smi -i 0 --query-gpu=memory.free --format=csv,noheader,nounits | tr -d '[:space:]')"
  if [[ "$free_mib" =~ ^[0-9]+$ ]] && (( free_mib >= 1024 )); then
    selected=1
    echo "Qwen4 context verified; free VRAM: $free_mib MiB"
  fi
fi
if (( selected != 1 )); then
  stop_attempt
  echo "Context $context failed startup/inference/VRAM check. Inspect $root/llama.log" >&2
  exit 1
fi
if [[ -f "$build/bin/.aicc-recipe" && "$(<"$build/bin/.aicc-recipe")" == "$recipe" ]]; then
  runtime_save llama-qwen4 "$build/bin" "$recipe"
  mkdir -p "$tested"
  printf '%s\n' "$proof" > "$tested/passed"
  runtime_save mali-verified "$tested" "$proof"
fi
if [[ "${1:-}" == --duo ]]; then
  if [[ "${AICC_TRACE_GPU:-}" == 1 ]] || (( free_mib < 8192 )); then
    stop_attempt
    rm -f "$pids/qwen4-model.pid"
    python3 "$AICC_HOME/bridge/gpu_control.py" 34816
    echo 'คืน VRAM ก่อนเตรียมพู่กัน (trace หรือพื้นที่เหลือน้อย)'
  else
    python3 -c 'import json,sys,os; print(json.dumps(dict(run=os.environ["AICC_RUN_ID"],pid=int(sys.argv[1]),baseline=int(sys.argv[2]),free=int(sys.argv[3]),loadSeconds=int(sys.argv[4])/1000,command=sys.argv[5:])))' \
      "$pid" "$baseline" "$free_mib" "$load_ms" "${server[@]}" > "$root/warm.tmp"
    mv -T "$root/warm.tmp" "$root/warm.json"
    echo 'มะลิผ่านการทดสอบ เก็บไว้ให้ Bridge ใช้ต่อ'
  fi
  if [[ "${AICC_TRACE_GPU:-}" == 1 ]]; then
    python3 -c 'from bridge.mali_config import trace_summary; import sys; print(trace_summary(sys.argv[1]))' "$root/llama.log"
  fi
  # The combined bridge owns every subsequent start and stop of this model.
  printf '%s ctx=%s\n' "$arch" "$context" > "$root/duo-fit"
  trap - ERR
  exit 0
fi
export AICC_QWEN4_VISION=1
AICC_MALI_LAUNCH="$(python3 -c 'import json, sys; print(json.dumps(dict(pid=sys.argv[1], baseline=sys.argv[2], loadSeconds=int(sys.argv[3])/1000, command=sys.argv[4:])))' "$pid" "$baseline" "$load_ms" "${server[@]}")"
export AICC_MALI_LAUNCH
bash "$AICC_HOME/pair-chat.sh" "$port" "$local_port" "$model" 9>&-
trap - ERR
python3 prepare.py --ready
if [[ "${AICC_SHARE:-0}" == 1 ]]; then exec bash "$AICC_HOME/start-share.sh" qwen4 "$port"; fi
"$AICC_LOCAL_ROOT/runpod/chat-gateway/venv/bin/python" "$AICC_HOME/bridge/pod_pair.py" "$port" chat
echo "MODEL READY ($model) • เปิดไฟล์ RunPod-$port.png เพื่อเชื่อมต่อ"
