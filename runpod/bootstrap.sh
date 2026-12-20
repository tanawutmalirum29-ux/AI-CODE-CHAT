#!/usr/bin/env bash
# Public entry point. Everything below is parsed before executing a streamed script.
bootstrap() {
  set -Eeuo pipefail
  umask 077
  export GIT_TERMINAL_PROMPT=0
  local remote=https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git
  local root=/workspace/runpod ref="${1:-main}" src temp cmd
  for cmd in git mountpoint flock realpath python3 curl nvidia-smi ss timeout; do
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
  if [[ "${2:-}" == combo ]]; then
    export RUNPOD_COMBO=1 RUNPOD_FORCE_PORTS=1
    # Stop supervisors first so children cannot immediately respawn.
    bash "$src/runpod/stop.sh" all 9>&-
    python3 "$src/runpod/chat-takeover.py" 8000 --combo 9>&-
    bash "$src/runpod/qwen3-vl-8b-abliterated.sh" --combo 9>&-
    bash "$src/runpod/image_quickstart.sh" 9>&-
    echo "COMBO READY: Image + wut-friend share the URL and API Key above (port 8001)."
    return 0
  fi
  unset RUNPOD_COMBO
  # No interactive prompts: stdin can be the curl pipe. Only idle image ports
  # are eligible, after checking the local listeners and the GPU queues.
  export RUNPOD_FORCE_PORTS="${RUNPOD_FORCE_PORTS:-1}"
  # Stop previous local image services, including legacy bridge ports.
  bash "$src/runpod/stop.sh" image 9>&-
  python3 - <<'PY'
import os, signal, time
from pathlib import Path
def old_services():
    for p in Path("/proc").iterdir():
        if not p.name.isdigit():
            continue
        try:
            args = (p / "cmdline").read_bytes().split(b"\0")
            if any(a.startswith(b"/workspace/") and a.endswith((b"/runpod/bridge/main.py", b"/ComfyUI/main.py")) for a in args):
                yield int(p.name)
        except OSError:
            pass
for sig in (signal.SIGTERM, signal.SIGKILL):
    for pid in list(old_services()):
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            pass
    time.sleep(2)
if list(old_services()):
    raise SystemExit("Old image services still running")
PY
  # Release the requested image port before starting the installer.
  if [[ -n "$(ss -H -lnt 'sport = :8001')" ]]; then
    echo 'Clearing TCP port 8001'
    if ss -H -lntp 'sport = :8001' | grep -q nginx; then
      if command -v supervisorctl >/dev/null; then
        timeout 10 supervisorctl stop nginx || true
      fi
      if command -v service >/dev/null; then
        timeout 15 service nginx stop || true
      fi
      nginx -s stop 2>/dev/null || true
      pkill -9 -x nginx || true
    fi
    local attempt pid pids
    for attempt in {1..15}; do
      pids="$(ss -H -lntp 'sport = :8001' | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u || true)"
      for pid in $pids; do
        [[ "$pid" != 1 && "$pid" != "$" ]] || continue
        kill -9 "$pid" 2>/dev/null || true
      done
      [[ -n "$(ss -H -lnt 'sport = :8001')" ]] || break
      sleep 1
    done
  fi
  python3 -c 'import socket; s=socket.socket(); s.bind(("0.0.0.0",8001)); s.listen(1); s.close()' ||
    { ss -lntp 'sport = :8001'; echo 'FAILED: TCP port 8001 is not free' >&2; return 1; }
  echo 'SUCCESS: PORT 8001 IS FREE'
  bash "$src/runpod/image_quickstart.sh" 9>&-
}
bootstrap "$@"
