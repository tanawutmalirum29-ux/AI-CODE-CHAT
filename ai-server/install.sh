#!/usr/bin/env bash
# Keep the original Pod entry point. Model files belong to the central RunPod installer.
install_ai_server() (
  set -euo pipefail
  umask 077
  if [[ -z "${AICC_UPSTREAM:-}" ]]; then
    if [[ -z "${RUNPOD_POD_ID:-}" || -n "${AICC_MALI_VARIANT:-}${AICC_MALI_PROFILE:-}" ]]; then
      echo 'มะลิใช้ Qwen4 Prompt บน RunPod (GPU 48 GB ขึ้นไป) เลือก qwen4 ใน README หรือกำหนด AICC_UPSTREAM เพื่อเชื่อม API ที่มีอยู่' >&2
      exit 2
    fi
    local launcher
    launcher="$(mktemp /tmp/aicc-qwen4.XXXXXXXX)"
    trap 'rm -f "$launcher"' EXIT
    curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh -o "$launcher"
    AICC_MODEL=qwen4 AICC_REF=main bash "$launcher" "$@"
    exit $?
  fi
  if (( $# )); then
    echo 'AI Server ที่เชื่อม AICC_UPSTREAM ให้ใช้แบบส่วนตัวเท่านั้น' >&2
    exit 2
  fi
  version=e622bde5cfd1fe3de7bf7a43868d9531a0cfef69
  export AICC_AI_HOME="${AICC_AI_HOME:-$HOME/.aicc-ai}"
  mkdir -p "$AICC_AI_HOME"
  cd "$AICC_AI_HOME"
  fetch_file() { curl --proto '=https' --proto-redir '=https' --retry 3 -fsSL "$1" -o "$2"; }
  if [[ -x ${PREFIX:-}/bin/pkg && -x /system/bin/getprop ]]; then
    packages=(npm curl tar libc++)
    if ! command -v node >/dev/null; then packages+=(nodejs-lts); fi
    pkg install -y "${packages[@]}"
  fi
  if ! node -e 'process.exit(+process.versions.node.split(".")[0]>=22?0:1)' 2>/dev/null || ! command -v npm >/dev/null; then
    case "$(uname -s)-$(uname -m)" in
      Linux-x86_64) platform=linux-x64; checksum=041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463 ;;
      Linux-aarch64) platform=linux-arm64; checksum=c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85 ;;
      Darwin-arm64) platform=darwin-arm64; checksum=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b ;;
      *) echo 'ต้องมี Node.js 22+ และ npm'; exit 1 ;;
    esac
    if [[ -x /system/bin/getprop ]]; then echo 'อัปเดต Node.js ใน Termux ก่อน'; exit 1; fi
    node_dir=node-v22.24.0-$platform
    if [[ ! -x $node_dir/bin/node ]]; then
      fetch_file "https://nodejs.org/dist/v22.24.0/$node_dir.tar.gz" node.tar.gz
      if command -v sha256sum >/dev/null; then
        echo "$checksum  node.tar.gz" | sha256sum -c -
      else
        echo "$checksum  node.tar.gz" | shasum -a 256 -c -
      fi
      tar xzf node.tar.gz
    fi
    export PATH="$PWD/$node_dir/bin:$PATH"
  fi
  if [[ ! -f $version/ai-server/.ready ]]; then
    mkdir -p "$version/ai-server"
    for file in package.json package-lock.json server.mjs; do
      fetch_file "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$version/ai-server/$file" "$version/ai-server/$file"
    done
    npm ci --prefix "$version/ai-server" --engine-strict --ignore-scripts --omit=dev --no-audit --no-fund
    touch "$version/ai-server/.ready"
  fi
  printf '#!/usr/bin/env bash\nexport PATH=%q AICC_AI_HOME=%q\ncd %q\nexec node ai-server/server.mjs "$@"\n' \
    "$PATH" "$AICC_AI_HOME" "$PWD/$version" > aicc-ai
  chmod 700 aicc-ai
  exec ./aicc-ai
)
install_ai_server "$@"
