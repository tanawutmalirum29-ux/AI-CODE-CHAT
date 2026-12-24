#!/usr/bin/env bash
# Outbound queue, loopback-only inference on the dedicated coder port.
set -Eeuo pipefail
umask 077
cd "$AICC_HOME"
if [[ "${AICC_PLAN:-0}" == 1 ]]; then exec python3 coder/preflight.py; fi
for cmd in nvidia-smi nvcc cmake g++ make python3 tar sha256sum; do
  command -v "$cmd" >/dev/null || { echo "ต้องใช้ RunPod CUDA development template ที่มี $cmd"; exit 1; }
done
[[ "$(uname -m)" == x86_64 ]] || exit 1
root="$AICC_LOCAL_ROOT/coder"
mkdir -p "$root" "$AICC_LOCAL_ROOT/runpod/pids"
pids="$AICC_LOCAL_ROOT/runpod/pids"
python3 prepare.py --probe
begin_gpu_handoff
bash stop.sh all
python3 chat-takeover.py
end_gpu_handoff
unset GITHUB_TOKEN
python3 -u coder/preflight.py
unset HF_TOKEN HUGGING_FACE_HUB_TOKEN RUNPOD_API_KEY AICC_RUNPOD_READ_KEY
source "$AICC_HOME/model-env.sh"
source "$AICC_HOME/runtime-cache.sh"
read_setting() { python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$root/config.json" "$1"; }
unset LLAMA_ARG_CACHE_IDLE_SLOTS LLAMA_ARG_CACHE_RAM LLAMA_ARG_MAIN_GPU
unset LLAMA_ARG_CTX_SIZE LLAMA_ARG_N_GPU_LAYERS LLAMA_ARG_FIT LLAMA_ARG_FIT_CTX LLAMA_ARG_FIT_TARGET
unset LLAMA_ARG_CPU_MOE LLAMA_ARG_N_CPU_MOE LLAMA_ARG_N_CPU_FFN LLAMA_ARG_OVERRIDE_TENSOR LLAMA_ARG_DEVICE
unset LLAMA_ARG_LAZY_MODE LLAMA_ARG_LOAD_MODE LLAMA_ARG_KV_OFFLOAD LLAMA_ARG_CACHE_TYPE_K LLAMA_ARG_CACHE_TYPE_V
gpu="$(read_setting gpu)"
model="$(read_setting model)"
export AICC_CODER_ASSET="$(read_setting asset)"
context="$(read_setting context)"
arch="$(read_setting compute)"
file="$(read_setting file)"
if [[ "${AICC_SHARE:-0}" != 1 ]]; then
  # The bundled npm must enforce allow-git/file/remote/directory for transitive dependencies.
  node_home="$root/node-v24.22.3"
  if [[ ! -e "$node_home" ]]; then runtime_restore coder-node "$node_home" v24.22.3-linux-x64-sha4f2b175a || true; fi
  if [[ ! -x "$node_home/bin/node" ]]; then
    curl --retry 3 -fLsS https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz -o "$root/node.tar.xz"
    echo "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb  $root/node.tar.xz" | sha256sum -c -
    mkdir -p "$node_home"
    tar xJf "$root/node.tar.xz" --strip-components=1 -C "$node_home"
  fi
  export PATH="$node_home/bin:$PATH"
  [[ "$(node -v)" == v24.22.3 && "$(npm -v)" == 11.19.1 ]] || exit 1
  runtime_save coder-node "$node_home" v24.22.3-linux-x64-sha4f2b175a
  python3 coder/sandbox.py setup
  python3 coder/sandbox.py self-test
fi
# Build only the selected Compute Capability. Pin native Qwen3-Coder parser.
src="$root/llama-b11000"
build="$root/build-b11000-$arch"
recipe="b11000-60199339bcff9092dd7273d371b52308c85a92de-cuda-arch=$arch-native=off-no-ui-no-tests-no-examples-no-openssl-v1"
if [[ "${AICC_RUNTIME_CACHE:-}" == refresh && -d "$build" ]]; then
  mv "$build" "$build.previous.$(date +%s%N)"
fi
if [[ ! -e "$build/bin" ]]; then runtime_restore llama-coder "$build/bin" "$recipe" || true; fi
if [[ ! -x "$build/bin/llama-server" ]] || ! "$build/bin/llama-server" --version >/dev/null 2>&1; then
  if [[ ! -d "$src/.git" ]]; then
    git clone --depth=1 --branch b11000 https://github.com/ggml-org/llama.cpp.git "$src"
  fi
  [[ "$(git -C "$src" rev-parse HEAD)" == 60199339bcff9092dd7273d371b52308c85a92de ]] || exit 1
  cmake -S "$src" -B "$build" -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="$arch" -DGGML_NATIVE=OFF \
    -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_OPENSSL=OFF
  jobs="$(python3 "$AICC_HOME/build_jobs.py")"
  echo "[build] Coder • $jobs งานพร้อมกัน • ใช้ CPU/RAM ตาม Pod"
  cmake --build "$build" --target llama-server -j "$jobs"
  printf '%s\n' "$recipe" > "$build/bin/.aicc-recipe"
fi
"$build/bin/llama-server" --version >/dev/null
port=18175
if [[ ",${AICC_BACKUP_PORTS:-}," == *,18175,* ]]; then port="$(python3 "$AICC_HOME/pod_ports.py")"; fi
python3 "$AICC_HOME/port_cleanup.py" "$port"
export CUDA_VISIBLE_DEVICES=0
export AICC_CODER_KEY_FILE="$root/local.key"
python3 -c 'import secrets; print(secrets.token_urlsafe(32))' >"$AICC_CODER_KEY_FILE"
# The install and build can take minutes. Sample again for this exact model.
placement="$(python3 -m coder.placement "$model" "$context")"
mapfile -t gpu_args <<< "$placement"
trap 'bash stop.sh coder' ERR
# Sample immediately before launch, while the prior AI is stopped.
before_free="$(nvidia-smi -i 0 --query-gpu=memory.free --format=csv,noheader,nounits 2>/dev/null || true)"
[[ "$before_free" =~ ^[0-9]+$ ]] || before_free=""
nohup "$build/bin/llama-server" --host 127.0.0.1 --port "$port" --no-ui --jinja --parallel 1 --api-key-file "$AICC_CODER_KEY_FILE" --cors-origins localhost \
  --model "$file" --alias "$model" --ctx-size "$context" "${gpu_args[@]}" \
  >"$root/llama.log" 2>&1 </dev/null &
pid=$!
echo "$pid" >"$pids/coder-model.pid"
for ((i=0; i<300; i++)); do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "llama-server หยุดระหว่างโหลด • ตรวจ $root/llama.log" >&2
    if [[ "$model" == qwen3-coder-next-80b ]]; then
      if [[ "$context" != 8192 ]]; then echo 'ลอง --context=8192 โดยเก็บไฟล์เดิม' >&2
      elif [[ "$AICC_CODER_ASSET" == qwen3-coder-next-80b ]]; then
        echo 'หาก log ระบุ CUDA out of memory ให้ลอง AICC_CODER_QUANT=ud-q3_k_m; ไม่ดาวน์โหลดไฟล์สำรองโดยอัตโนมัติหลังล้มเหลว' >&2
      fi
    fi
    bash stop.sh coder
    exit 1
  fi
  if curl -fs --max-time 2 "http://127.0.0.1:$port/health" >/dev/null; then break; fi
  sleep 2
done
ctx="$(python3 -c 'from coder.model import LocalModel; import sys; print(LocalModel(sys.argv[1],int(sys.argv[2]),0).request("/props")["default_generation_settings"]["n_ctx"])' "$model" "$port")"
[[ "$ctx" =~ ^[1-9][0-9]*$ && ( "$model" != qwen3-coder-next-80b || "$ctx" == "$context" ) ]] || { echo "ตรวจ Context ของ llama.cpp ไม่สำเร็จ"; exit 1; }
python3 -m coder.placement check "$model" "$root/llama.log" "${gpu_args[1]}" "$before_free"
if [[ -f "$build/bin/.aicc-recipe" && "$(<"$build/bin/.aicc-recipe")" == "$recipe" ]]; then
  runtime_save llama-coder "$build/bin" "$recipe"
fi
# For the new high-tier architecture, even Share must pass the small
# native tool-calling/streaming smoke on the actual Pod before advertising.
options=(--model "$model" --port "$port" --context "$ctx" --gpu "$gpu")
if [[ "$model" == qwen3-coder-next-80b ]]; then
  python3 "$AICC_HOME/coder/worker.py" "${options[@]}" --health
fi
# Volunteers only expose text inference. Never start the GitHub agent, tools or command runner.
if [[ "${AICC_SHARE:-0}" == 1 ]]; then
  case "$model" in
    qwen3-coder-30b) share_profile=coder30 ;;
    qwen3-coder-next-80b) share_profile=coder48 ;;
    qwen25-coder-14b) share_profile=coder14 ;;
    *) exit 2 ;;
  esac
  AICC_PROFILE="$AICC_CODER_ASSET" python3 prepare.py --ready
  trap - ERR
  exec bash "$AICC_HOME/start-share.sh" "$share_profile" "$port"
fi
if [[ "$model" != qwen3-coder-next-80b ]]; then
  python3 "$AICC_HOME/coder/worker.py" "${options[@]}" --health
fi
site="${AICC_SITE:-}"
if [[ -z "$site" && ! -s "$root/connection.json" ]]; then
  read -rp 'URL ของเว็บ AI Code Chat (https://...): ' site </dev/tty
fi
if [[ -n "$site" ]]; then
  pair_options=()
  if [[ "${AICC_REPAIR_PAIR:-0}" != 1 ]]; then pair_options+=(--reuse-pairing); fi
  python3 "$AICC_HOME/coder/worker.py" --site "$site" "${pair_options[@]}" </dev/tty
elif [[ "${AICC_REPAIR_PAIR:-0}" == 1 ]]; then
  echo 'ระบุ AICC_SITE พร้อม --re-pair เพื่อจับคู่ใหม่' >&2
  exit 2
fi
stamp="$root/starting"
touch "$stamp"
nohup python3 -u "$AICC_HOME/coder/worker.py" "${options[@]}" >"$root/worker.log" 2>&1 </dev/null &
worker=$!
echo "$worker" >"$pids/coder-worker.pid"
for ((i=0; i<30; i++)); do
  if ! kill -0 "$worker" 2>/dev/null; then tail -n 8 "$root/worker.log" >&2; break; fi
  if [[ "$root/online" -nt "$stamp" ]]; then
    AICC_PROFILE="$AICC_CODER_ASSET" python3 prepare.py --ready
    echo "Worker เชื่อมต่อแล้ว • นักพัฒนา AI • $model • $ctx tokens"
    exit 0
  fi
  sleep 1
done
echo "ตรวจ $root/worker.log • ถ้ารหัสเดิมถูกตัด ให้ใช้ AICC_SITE และ --re-pair พร้อมรหัสใหม่"
bash stop.sh coder
exit 1
