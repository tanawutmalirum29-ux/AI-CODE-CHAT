#!/usr/bin/env bash
# Parse the complete function before executing a streamed installer.
install_aicc() (
  set -Eeuo pipefail
  umask 077
  export GIT_TERMINAL_PROMPT=0 AICC_STARTED="$(date +%s)"
  local profile="${AICC_MODEL:-}" ref="${AICC_REF:-main}" arg chosen="" storage=""
  export AICC_SHARE=0 AICC_BACKUP=0
  unset AICC_BACKUP_PORTS
  for arg in "$@"; do
    case "$arg" in
      --share) export AICC_SHARE=1 ;;
      --qr) export AICC_BACKUP=1 ;;
      --local|--global|--network)
        [[ -z "$storage" ]] || { echo 'เลือกพื้นที่เก็บเพียงแบบเดียว' >&2; exit 2; }
        storage="${arg#--}"; export AICC_STORAGE="$storage" ;;
      --*) echo 'ไม่รู้จักตัวเลือกการติดตั้ง' >&2; exit 2 ;;
      *) [[ -z "$chosen" ]] || exit 2; chosen="$arg" ;;
    esac
  done
  if [[ "$AICC_BACKUP" == 1 && "$AICC_SHARE" != 1 ]]; then
    echo 'ใช้ --share --qr ด้วยกัน หรือเอา --qr ออกเพื่อใช้การติดตั้งส่วนตัว' >&2
    exit 2
  fi
  profile="${profile:-$chosen}"
  local remote=https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git
  local root src temp cmd
  if [[ -n "${AICC_REMOVE:-}" && -z "$profile" ]]; then profile=remove; fi
  if [[ -z "$profile" ]]; then
    printf '%s\n' 'เลือกชุด AI' '1) Qwen3 14B' '2) Qwen3 32B' '3) แชทและอ่านภาพ Qwen3.5 27B Abliterated' \
      '4) ภาพ Qwen Rapid AIO v23' '5) เจนภาพ + Qwen3.5 27B Abliterated' '6) HyperSwap 1a' '7) ภาพ + วิดีโอ Wan 2.2' '8) นักพัฒนา AI' '9) Qwen4 Prompt (ข้อความ)' '10) ภาพ + วิดีโอ Sulphur 2 (ทดลอง)'
    read -r profile </dev/tty || { echo 'กำหนด AICC_MODEL ก่อน bash' >&2; exit 2; }
  fi
  case "$profile" in
    1|14|14B) profile=14 ;; 2|32|32B) profile=32 ;; 3|vl) profile=vl ;;
    4|image) profile=image ;; 5|combo) profile=combo ;; 6|hyperswap) profile=hyperswap ;;
    7|video) profile=video ;; 8|coder) profile=coder ;; 9|qwen4) profile=qwen4 ;; 10|sulphur) profile=sulphur ;; wan|volume|scan|migrate|mali4|mali4u|mali17|mali06) ;;
    remove) [[ -n "${AICC_REMOVE:-}" ]] || { echo 'ระบุชุดเดิมด้วย AICC_REMOVE' >&2; exit 2; } ;;
    *) echo 'ไม่รู้จักชุด AI' >&2; exit 2 ;;
  esac
  if [[ "$AICC_SHARE" == 1 ]]; then
    case "$profile" in
      volume|migrate|scan|remove) echo 'คำสั่งจัดการไฟล์ไม่รองรับ --share' >&2; exit 2 ;;
      wan) echo 'โหมดแชร์ Wan จะติดตั้งชุด video และเปิด API'; profile=video ;;
    esac
    echo "--share • $profile • อนุญาตให้ ai-code-chat.tanawutmalirum29.workers.dev ส่งงาน AI มายัง GPU นี้"
    echo 'เจ้าของ Pod รับค่าเช่าและค่าบริการ กด Ctrl+C เพื่อหยุดแชร์ การหยุดแชร์ไม่ได้ปิด Pod'
    local backup_flags=()
    if [[ "$AICC_BACKUP" == 1 ]]; then
      backup_flags=(--qr)
      echo 'สำรองด้วย QR, URL และ API Key บนพอร์ต HTTP ของ Pod ที่ตรวจผ่าน เก็บข้อมูลเชื่อมต่อเป็นความลับ'
    fi
    [[ -z "${AICC_REMOVE:-}" ]] || { echo 'แยกคำสั่งลบโมเดลออกจาก --share' >&2; exit 2; }
    if [[ "${AICC_PLAN:-0}" != 1 ]]; then
      [[ -n "${RUNPOD_POD_ID:-}" ]] || { echo 'ใช้ --share ภายใน Runpod เท่านั้น' >&2; exit 2; }
      if [[ "$profile" == mali* ]]; then
        local launcher
        launcher="$(mktemp /tmp/aicc-mali.XXXXXXXX)"
        trap 'rm -f "$launcher"' EXIT
        curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$ref/ai-server/install.sh" -o "$launcher"
        AICC_MALI_PROFILE="$profile" bash "$launcher" --share "${backup_flags[@]}"
        exit $?
      fi
    fi
  fi
  if [[ "${AICC_PLAN:-0}" != 1 && $EUID == 0 ]] && command -v apt-get >/dev/null; then
    local packages=()
    command -v git >/dev/null || packages+=(git)
    [[ "$profile" =~ ^(remove|volume|scan|migrate|mali.*)$ ]] || command -v ss >/dev/null || packages+=(iproute2)
    command -v flock >/dev/null || packages+=(util-linux)
    if [[ "$profile" == qwen4 ]]; then
      for cmd in cmake make g++ sha256sum; do
        command -v "$cmd" >/dev/null || packages+=("$cmd")
      done
    elif [[ "$profile" == coder ]]; then
      for cmd in cmake make g++ xz; do
        if ! command -v "$cmd" >/dev/null; then
          if [[ "$cmd" == xz ]]; then packages+=(xz-utils); else packages+=("$cmd"); fi
        fi
      done
      if [[ "$AICC_SHARE" == 0 ]]; then
        command -v bwrap >/dev/null || packages+=(bubblewrap)
        dpkg-query -W libseccomp2 >/dev/null 2>&1 || packages+=(libseccomp2)
      fi
    elif [[ "$profile" == hyperswap ]]; then
      command -v ffmpeg >/dev/null || packages+=(ffmpeg)
    elif [[ "$profile" =~ ^(vl|combo|14|32)$ ]]; then
      command -v zstd >/dev/null || packages+=(zstd)
    fi
    if (( ${#packages[@]} )); then
      apt-get update
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${packages[@]}"
    fi
  fi
  for cmd in git flock realpath python3 curl; do
    command -v "$cmd" >/dev/null || { echo "ต้องมี $cmd" >&2; exit 1; }
  done
  export AICC_LOCAL_ROOT="${AICC_LOCAL_ROOT:-/opt/aicc}"
  # Check the backing mount BEFORE creating any runtime file, including the lock.
  python3 - "$AICC_LOCAL_ROOT" <<'PY'
from pathlib import Path
import os, re, sys
local = Path(sys.argv[1])
if not re.fullmatch(r"/[A-Za-z0-9_./-]+", sys.argv[1]) or local.resolve() != local or len(local.parts) < 3:
    sys.exit("ใช้ AICC_LOCAL_ROOT เป็นโฟลเดอร์เฉพาะบนดิสก์ใน Pod")
for line in Path("/proc/self/mountinfo").read_text().splitlines():
    mount = Path(line[4])
    if mount != Path("/") and (mount.is_relative_to(local) or local.is_relative_to(mount)):
        sys.exit("runtime ต้องอยู่บน container disk นอกทุก Volume")
if local.exists() and (local.stat().st_uid != os.geteuid() or local.stat().st_mode & 0o022):
    sys.exit("โฟลเดอร์ runtime มีเจ้าของอื่นหรือเปิดให้ผู้อื่นเขียน")
PY
  root="$AICC_LOCAL_ROOT/runpod"
  [[ "$(realpath -m "$root")" == "$root" && ! -L "$root/bootstrap.lock" ]] || exit 1
  mkdir -p "$root" "$AICC_LOCAL_ROOT/tmp"
  export TMPDIR="$AICC_LOCAL_ROOT/tmp" PIP_CACHE_DIR="$AICC_LOCAL_ROOT/.cache/pip"
  cd "$AICC_LOCAL_ROOT"
  exec 9>"$root/bootstrap.lock"
  flock -n 9 || { echo 'กำลังติดตั้งใน Pod นี้' >&2; exit 1; }
  src="$root/source"
  git check-ref-format --branch "$ref" >/dev/null
  if [[ ! -e "$src" && ! -L "$src" ]]; then
    temp="$(mktemp -d "$root/.source.XXXXXXXX")"
    git clone --single-branch --branch "$ref" "$remote" "$temp"
    mv -T "$temp" "$src"
  else
    [[ ! -L "$src" && -d "$src/.git" && "$(git -C "$src" config --get remote.origin.url)" == "$remote" ]] ||
      { echo "พบโฟลเดอร์อื่นที่ $src จึงไม่เขียนทับ" >&2; exit 1; }
    git -C "$src" fetch --no-tags origin "refs/heads/$ref"
    git -C "$src" diff --quiet HEAD && git -C "$src" merge-base --is-ancestor HEAD FETCH_HEAD ||
      { echo 'checkout มีการแก้ไขหรือประวัติแยกจาก GitHub จึงไม่เขียนทับ' >&2; exit 1; }
    git -C "$src" merge --ff-only FETCH_HEAD
  fi
  git -C "$src" log -1 --format='Git %h'
  export AICC_HOME="$src/runpod" AICC_PROFILE="$profile"
  # Retain only the original search paths for read-only import before isolating runtime caches.
  export AICC_ORIGINAL_HOME="${HOME:-/root}"
  export AICC_ORIGINAL_CACHES="${HF_HOME:-}:${TORCH_HOME:-}:${XDG_CACHE_HOME:-$AICC_ORIGINAL_HOME/.cache}/huggingface:${XDG_CACHE_HOME:-$AICC_ORIGINAL_HOME/.cache}/modelscope"
  # The template may point HOME or caches at a mounted /workspace.
  export HOME="$AICC_LOCAL_ROOT/home" XDG_CACHE_HOME="$AICC_LOCAL_ROOT/.cache"
  export XDG_CONFIG_HOME="$HOME/.config" HF_HOME="$XDG_CACHE_HOME/huggingface"
  export CUDA_CACHE_PATH="$XDG_CACHE_HOME/cuda" TORCH_HOME="$XDG_CACHE_HOME/torch"
  mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
  if [[ "$AICC_BACKUP" == 1 && "${AICC_PLAN:-0}" != 1 ]]; then
    # Capture candidate numbers before local runtimes replace AICC_PUBLIC_PORT
    # and discard Runpod credentials. Never make sharing depend on a proxy.
    AICC_BACKUP_PORTS="$(python3 "$AICC_HOME/pod_ports.py" --backup-ports)" || AICC_BACKUP_PORTS=""
    export AICC_BACKUP_PORTS
  fi
  bash "$AICC_HOME/launch.sh" 9>&-
)
install_aicc "$@"
