#!/usr/bin/env bash
# Parse the complete function before executing a streamed installer.
install_aicc() (
  set -Eeuo pipefail
  umask 077
  export GIT_TERMINAL_PROMPT=0 AICC_STARTED="${AICC_BOOT_TIME:-$(date +%s)}"
  export AICC_RUN_ID="$BASHPID-$(date +%s%N)"
  local profile="${AICC_MODEL:-}" ref="${AICC_REF:-main}" arg chosen="" storage=""
  unset AICC_SHARE AICC_BACKUP AICC_BACKUP_PORTS
  export AICC_PRIVATE_QR=0
  for arg in "$@"; do
    case "$arg" in
      --context=*) export AICC_CONTEXT="${arg#*=}" ;;
      --verify-full) export AICC_VERIFY_FULL=1 ;;
      --rebuild) export AICC_RUNTIME_CACHE=refresh ;;
      --no-runtime-cache) export AICC_RUNTIME_CACHE=off ;;
      --direct-models) echo "เลิกอ่านตรงจาก Volume — ใช้ Pod Disk เท่านั้น" >&2 ;;
      --replica-models) echo "ใช้ Pod Disk เท่านั้น ไม่คัดลอกจาก Volume" >&2 ;;
      --reclaim-port) export AICC_RECLAIM_PORT=1 ;;
      --re-pair) export AICC_REPAIR_PAIR=1 ;;
      --share) echo "ยกเลิก Share แล้ว ใช้ QR ส่วนตัวแทน" >&2; export AICC_PRIVATE_QR=1 ;;
      --qr) export AICC_PRIVATE_QR=1 ;;
      --local|--global|--network|--auto)
        [[ -z "$storage" ]] || { echo 'เลือกพื้นที่เก็บเพียงแบบเดียว' >&2; exit 2; }
        storage=local; if [[ "$arg" != --local ]]; then echo "เลิกใช้ตัวเลือก $arg — ใช้ Pod Disk เท่านั้น" >&2; fi ;;
      --*) echo 'ไม่รู้จักตัวเลือกการติดตั้ง' >&2; exit 2 ;;
      *) [[ -z "$chosen" ]] || exit 2; chosen="$arg" ;;
    esac
  done
  profile="${chosen:-$profile}"
  export AICC_STORAGE=local AICC_POD_DISK_ONLY=1 AICC_DIRECT_MODELS=0 AICC_WORKSPACE_QR=0
  echo "[storage] Pod Disk only • ไม่อ่านหรือเขียน Global/Network Volume"
  local remote=https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git
  local root src temp cmd
  if [[ -n "${AICC_REMOVE:-}" && -z "$profile" ]]; then profile=remove; fi
  if [[ -z "$profile" ]]; then
    printf '%s\n' 'เลือกชุด AI' '9) สนทนาและวิเคราะห์ภาพ · มะลิ Qwen4' \
      '8) เขียนโค้ดและพัฒนาโปรเจกต์ · AI Coder' '4) สร้างและแก้ไขภาพ · พู่กัน' \
      '11) มะลิ + พู่กัน · แชทและสร้างภาพ' '6) แก้ไขภาพ · HyperSwap 1a' \
      '7) Video AI · Wan 2.2 + พู่กัน' '10) Video AI · Sulphur 2 + พู่กัน (ทดลอง)'
    read -r profile </dev/tty || { echo 'กำหนด AICC_MODEL ก่อน bash' >&2; exit 2; }
  fi
  case "$profile" in
    coder14|coder30|coder48) export AICC_CODER="${profile#coder}"; profile=coder ;;
    4|image) profile=image ;; 6|hyperswap) profile=hyperswap ;;
    7|video) profile=video ;; 8|coder) profile=coder ;; 9|qwen4) profile=qwen4 ;;
    10|sulphur) profile=sulphur ;; 5|combo|11|duo) profile=duo ;;
    volume|migrate) echo "เลิกใช้การตรวจ/ย้าย Volume แล้ว ไม่แตะไฟล์เดิม" >&2; exit 2 ;;
    movie-image|movie-video|wan|scan|clean-retired) ;;
    1|14|14B|2|32|32B|3|vl|mali4|mali4u|mali17|mali06)
      echo 'ชุดแชทนี้เลิกใช้แล้ว ใช้ qwen4 สำหรับมะลิ หรือ duo สำหรับมะลิ + พู่กัน' >&2
      exit 2 ;;
    remove) [[ -n "${AICC_REMOVE:-}" ]] || { echo 'ระบุชุดเดิมด้วย AICC_REMOVE' >&2; exit 2; } ;;
    *) echo 'ไม่รู้จักชุด AI' >&2; exit 2 ;;
  esac
  # Private APIs use HTTP 8001 by default.
  if [[ "$AICC_PRIVATE_QR" == 1 ]]; then
    [[ "$profile" != wan ]] || profile=video
    export AICC_PORT="${AICC_PORT:-8001}"
  fi
  if [[ "${AICC_REPAIR_PAIR:-0}" == 1 && ( "$profile" != coder || "$AICC_PRIVATE_QR" == 1 ) ]]; then
    echo 'ใช้ --re-pair เฉพาะ Coder ส่วนตัว ไม่ใช้กับ QR API' >&2; exit 2
  fi
  if [[ "${AICC_RECLAIM_PORT:-0}" == 1 ]]; then
    [[ "${AICC_PORT:-}" =~ ^[1-9][0-9]{0,4}$ ]] && (( AICC_PORT <= 65535 && AICC_PORT != 22 && AICC_PORT != 8888 )) ||
      { echo 'ใช้ --reclaim-port พร้อม AICC_PORT ที่ระบุ ห้ามใช้ 22 หรือ 8888' >&2; exit 2; }
    echo "อนุญาตหยุดบริการที่ครองพอร์ต $AICC_PORT (บริการเดียวกันอาจครองพอร์ตอื่นด้วย)"
  fi
  if [[ "${AICC_PLAN:-0}" != 1 && "$profile" =~ ^(movie-image|movie-video|image|video|duo|sulphur|hyperswap|qwen4|coder)$ ]]; then
    echo 'คำสั่งใหม่จะแทนที่งาน AI เดิมใน Pod รวมถึงคิวเดิม'
  fi
  if [[ "$AICC_PRIVATE_QR" == 1 ]]; then
    [[ "$profile" =~ ^(movie-image|movie-video|image|video|duo|sulphur|hyperswap|qwen4|coder)$ ]] || { echo 'QR ใช้กับชุด AI ที่เปิด API เท่านั้น' >&2; exit 2; }
    echo 'QR ส่วนตัว • URL และ API Key'
  fi
  if [[ "${AICC_PLAN:-0}" != 1 && $EUID == 0 ]] && command -v apt-get >/dev/null; then
    local packages=()
    command -v git >/dev/null || packages+=(git)
    [[ "$profile" =~ ^(remove|volume|scan|migrate|clean-retired)$ ]] || command -v ss >/dev/null || packages+=(iproute2)
    command -v flock >/dev/null || packages+=(util-linux)
    if [[ "$profile" == qwen4 || "$profile" == duo ]]; then
      for cmd in cmake make g++ sha256sum; do
        command -v "$cmd" >/dev/null || packages+=("$cmd")
      done
    elif [[ "$profile" == coder ]]; then
      for cmd in cmake make g++ xz; do
        if ! command -v "$cmd" >/dev/null; then
          if [[ "$cmd" == xz ]]; then packages+=(xz-utils); else packages+=("$cmd"); fi
        fi
      done
      if [[ "$AICC_PRIVATE_QR" == 0 ]]; then
        command -v bwrap >/dev/null || packages+=(bubblewrap)
        dpkg-query -W libseccomp2 >/dev/null 2>&1 || packages+=(libseccomp2)
      fi
    elif [[ "$profile" == hyperswap ]]; then
      command -v ffmpeg >/dev/null || packages+=(ffmpeg)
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
  # A share worker can hold the old bootstrap lock indefinitely. Elect before
  # taking it. The launch child unlocks fd 6 only after inheriting its run ID.
  if [[ "${AICC_PLAN:-0}" != 1 && "$profile" =~ ^(movie-image|movie-video|image|video|duo|sulphur|hyperswap|qwen4|coder)$ ]]; then
    [[ "${RUNPOD_POD_ID:-}" =~ ^[a-z0-9][a-z0-9-]{4,55}$ ]] || exit 2
    [[ ! -L "$root/election.lock" ]] || exit 1
    git check-ref-format --branch "$ref" >/dev/null
    if [[ "$profile" == duo || "$profile" == qwen4 || "$profile" == coder ]]; then
      command -v nvcc >/dev/null && [[ "$(uname -m)" == x86_64 ]] || exit 2
    fi
    if [[ "$profile" == coder ]]; then [[ "${AICC_CODER:-auto}" =~ ^(14|30|48|auto)$ ]] || exit 2; fi
    if [[ "$profile" == qwen4 || "$profile" == coder ]]; then [[ -z "${AICC_REMOVE:-}" ]] || exit 2; fi
    export AICC_ELECTION=1
    exec 6>"$root/election.lock"
    flock -w 45 6 || { echo "ตรวจ Git หรือสิทธิ์เปิดชุดก่อนหน้าไม่ทัน" >&2; exit 1; }
    python3 - "$root" "$profile" "${AICC_ORDER:-${AICC_RUN_ID#*-}}" <<'PY'
import os, re, signal, subprocess, sys, time
from pathlib import Path

root, profile, order = sys.argv[1:]
root = Path(root)
home = root / "source/runpod"
if profile in ("duo", "qwen4"):
    s = os.getenv("AICC_CONTEXT", "8192").lower()
    if not re.fullmatch("[1-9][0-9]{0,6}k?", s) or not 4096 <= int(s.rstrip("k")) * (1024 if s.endswith("k") else 1) <= 1048576:
        sys.exit("Context ไม่ถูกต้อง")
total = int(subprocess.check_output(["nvidia-smi", "-i", "0", "--query-gpu=memory.total",
                                     "--format=csv,noheader,nounits"], timeout=5))
if total < {"duo":45000, "qwen4":45000, "coder":{"48":45000,"30":22000}.get(os.getenv("AICC_CODER"),12288),
            "video":15000, "sulphur":45000, "movie-image":45000, "movie-video":45000}.get(profile, 4096):
    sys.exit("VRAM รวมไม่พอสำหรับโปรไฟล์นี้")
# Previous managed services may be stopped by the election below. Inspect
# the durable Bridge queue first, before signalling even a single process.
if profile == "movie-video":
    import json, sqlite3
    manifest = home / "manifests/assets.json"
    if manifest.is_file() and os.getenv("AICC_REMOVE") != "movie-image":
        for item in json.loads(manifest.read_text()).get("movie-image", []):
            if any((root.parent / (item["path"] + suffix)).exists() for suffix in ("", ".part", ".part.ranges")):
                sys.exit("ยังมีทิวาบน Pod ตรวจภาพทั้งเรื่องแล้วใช้คำสั่งสลับชุดจาก Movie Studio")
    journal = root / "jobs/images/jobs.sqlite3"
    if journal.exists():
        with sqlite3.connect(journal.as_uri()+"?mode=ro", uri=True) as db:
            if db.execute("select 1 from jobs where status not in ('completed','cancelled','failed') limit 1").fetchone():
                sys.exit("ยังมีงานภาพค้างใน Bridge รอให้เสร็จก่อนเปิดเวหา")
latest = root / "latest-start"
if latest.is_symlink() or (latest.exists() and int(latest.read_text()) >= int(order)):
    sys.exit("มีคำสั่งเปิดชุดใหม่กว่าแล้ว")
tmp = root / ("order-" + os.environ["AICC_RUN_ID"])
with tmp.open("x") as out:
    out.write(order)
tmp.replace(latest)

def managed(proc):
    if proc.stat().st_uid != os.geteuid():
        return False
    args = (proc / "cmdline").read_bytes().split(b"\0")
    if not args[0] or any(os.path.basename(a).startswith((b"sshd", b"jupyter")) for a in args):
        return False
    env = set((proc / "environ").read_bytes().split(b"\0"))
    # The original launcher passes these through exec, even to detached
    # supervisors, QR proxies, hash readers and package/build children.
    if (b"AICC_HOME=" + bytes(home) in env and b"AICC_LOCAL_ROOT=" + bytes(root.parent) in env
            and any(re.fullmatch(rb"AICC_RUN_ID=\d+-\d+", e) for e in env)
            and b"AICC_RUN_ID=" + os.fsencode(os.environ["AICC_RUN_ID"]) not in env):
        return True
    # Older wake() deliberately supplied a minimal environment.
    exe = (proc / "exe").resolve(strict=True)
    return (exe.parent.parent.parent == root / "qwen4-prompt" and exe.parent.name == "bin"
            and exe.parent.parent.name.startswith("build-b13005-") and exe.name == "llama-server"
            and b"qwen4-prompt" in args and b"--alias" in args and exe == Path(os.fsdecode(args[0])))

sent = set()
started = time.monotonic()
while True:
    elapsed = time.monotonic() - started
    live = 0
    for proc in Path("/proc").glob("[0-9]*"):
        pid = int(proc.name)
        if pid in (1, os.getpid(), os.getppid()):
            continue
        try:
            fd = os.pidfd_open(pid)
            try:
                if not managed(proc):
                    continue
                live += 1
                sig = signal.SIGTERM if elapsed < 2 else signal.SIGKILL
                if (pid, sig) not in sent:
                    signal.pidfd_send_signal(fd, sig)
                    print(f"[AI] {sig.name} PID {pid}", flush=True)
                    sent.add((pid, sig))
            finally:
                os.close(fd)
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    if not live:
        break
    if elapsed > 5:
        sys.exit("โปรเซส AI เดิมยังไม่ออก ยกเลิกเพื่อป้องกันเปิดซ้อน")
    time.sleep(.1)
PY
  fi
  exec 9>"$root/bootstrap.lock"
  if ! flock -n 9; then
    # An older install.sh keeps fd 9 while its foreground share worker is
    # running. Replace only that worker, never a still-installing process.
    if [[ "${AICC_PLAN:-0}" != 1 && "$profile" =~ ^(movie-image|movie-video|image|video|duo|sulphur|hyperswap|qwen4|coder)$ ]]; then
      python3 - "$root" <<'PY'
import os, select, signal, sys
from pathlib import Path
root = Path(sys.argv[1])
worker = bytes(root / "source/runpod/share_worker.py")
for proc in Path("/proc").glob("[0-9]*"):
    try:
        args = (proc / "cmdline").read_bytes().split(b"\0")
        if args[1:3] != [b"-u", worker]:
            continue
        fd = os.pidfd_open(int(proc.name))
        try:
            parent = (proc / "stat").read_text().rsplit(")", 1)[1].split()[1]
            if not Path(f"/proc/{parent}/fd/9").samefile(root / "bootstrap.lock"):
                continue
            if args != (proc / "cmdline").read_bytes().split(b"\0"):
                continue
            print("หยุดตัวแชร์เดิมเพื่อเปิดชุดใหม่จาก Terminal นี้", flush=True)
            signal.pidfd_send_signal(fd, signal.SIGTERM)
            if not select.select([fd], [], [], 8)[0]:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
            break
        finally:
            os.close(fd)
    except (FileNotFoundError, PermissionError, ProcessLookupError):
        continue
PY
    fi
    flock -w 2 9 || { echo 'กำลังติดตั้งใน Pod นี้' >&2; exit 1; }
  fi
  AICC_DISK_START="$(python3 -c 'import shutil; print(shutil.disk_usage(".").free)')"
  export AICC_DISK_START
  src="$root/source"
  git check-ref-format --branch "$ref" >/dev/null
  if [[ ! -e "$src" && ! -L "$src" ]]; then
    temp="$(mktemp -d "$root/.source.XXXXXXXX")"
    git clone --depth 1 --single-branch --branch "$ref" "$remote" "$temp"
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
  bash "$AICC_HOME/launch.sh" 9>&-
)
install_aicc "$@"
