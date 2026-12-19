#!/usr/bin/env bash
# Public entry point. Everything below is parsed before executing a streamed script.
bootstrap() {
  set -Eeuo pipefail
  umask 077
  export GIT_TERMINAL_PROMPT=0
  local remote=https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git
  local root=/workspace/runpod ref="${1:-main}" src temp cmd
  for cmd in git mountpoint flock realpath python3 curl nvidia-smi; do
    command -v "$cmd" >/dev/null || { echo "ต้องใช้ RunPod PyTorch GPU template ที่มี $cmd" >&2; return 1; }
  done
  mountpoint -q /workspace && [[ -w /workspace && "$(realpath -m "$root")" == "$root" ]] ||
    { echo 'ต้องต่อ Network Volume ที่เขียนได้ที่ /workspace ก่อนเริ่ม' >&2; return 1; }
  mkdir -p "$root"
  exec 9>"$root/bootstrap.lock"
  flock -n 9 || { echo 'กำลังติดตั้งอยู่ใน Volume นี้' >&2; return 1; }
  src="$root/source"
  echo '[1/6] ตรวจซอร์สโค้ด GitHub'
  git check-ref-format --branch "$ref" >/dev/null
  if [[ ! -e "$src" ]]; then
    temp="$(mktemp -d "$root/.source.XXXXXXXX")"
    git clone --single-branch --branch "$ref" "$remote" "$temp"
    mv -T "$temp" "$src"
  else
    [[ ! -L "$src" && -d "$src/.git" && "$(git -C "$src" remote get-url origin)" == "$remote" ]] ||
      { echo "พบโฟลเดอร์อื่นที่ $src จึงไม่เขียนทับ" >&2; return 1; }
    git -C "$src" fetch --no-tags origin "refs/heads/$ref"
    git -C "$src" diff --quiet HEAD && git -C "$src" merge-base --is-ancestor HEAD FETCH_HEAD ||
      { echo 'มีการแก้ไขใน checkout หรือประวัติแยกจาก GitHub จึงไม่เขียนทับ' >&2; return 1; }
    git -C "$src" merge --ff-only FETCH_HEAD
  fi
  git -C "$src" log -1 --format='Git %h'
  # No interactive prompts: stdin can be the curl pipe. Only idle image ports
  # are eligible, after checking the local listeners and the GPU queues.
  export RUNPOD_FORCE_PORTS="${RUNPOD_FORCE_PORTS:-1}"
  bash "$src/runpod/image_quickstart.sh" 9>&-
}
bootstrap "$@"
