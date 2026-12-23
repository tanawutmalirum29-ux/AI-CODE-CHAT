#!/usr/bin/env bash
# Use the already-installed gateway venv when possible. The outbound worker
# itself needs only the Python standard library, even if QR setup fails.
set -euo pipefail
umask 077
home="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${AICC_LOCAL_ROOT:?}"
python=python3
if [[ "${AICC_SHARE:-0}" == 1 && "${AICC_BACKUP:-0}" == 1 ]]; then
  case "$1" in
    qwen4) env_dir="$root/runpod/chat-gateway/venv" ;;
    hyperswap) env_dir="$root/runpod/hyperswap/venv" ;;
    coder*) env_dir="$root/venvs/qr" ;;
    *) env_dir="$root/venvs/bridge" ;;
  esac
  if [[ -z "${AICC_BACKUP_PORTS:-}" ]]; then
    echo 'ไม่มีพอร์ตสำรอง ตรวจ Connect → HTTP services และ AICC_PORT ยังใช้การแชร์อัตโนมัติได้' >&2
    export AICC_BACKUP=0
  elif [[ -x "$env_dir/bin/python" ]] && "$env_dir/bin/python" -c 'import segno, httpx, uvicorn, fastapi'; then
    python="$env_dir/bin/python"
  elif python3 -c 'import segno, httpx, uvicorn, fastapi' 2>/dev/null; then
    python=python3
  else
    source "$home/create-venv.sh"
    source "$home/runtime-cache.sh"
    env_dir="$root/venvs/qr"
    if [[ ! -e "$env_dir" ]]; then runtime_restore qr-env "$env_dir" qr-fastapi-uvicorn-httpx-segno-1.6.6-v1 || true; fi
    if [[ -x "$env_dir/bin/python" ]] && "$env_dir/bin/python" -c 'import segno, httpx, uvicorn, fastapi' && "$env_dir/bin/python" -m pip check; then
      python="$env_dir/bin/python"
    elif (create_local_venv python3 "$env_dir" && "$env_dir/bin/python" -m pip install --quiet --retries 1 \
        'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'httpx>=0.27,<1' 'segno==1.6.6'); then
      python="$env_dir/bin/python"
      runtime_save qr-env "$env_dir" qr-fastapi-uvicorn-httpx-segno-1.6.6-v1
    else
      echo 'เตรียมระบบ QR ไม่สำเร็จ จะลองเชื่อมเว็บอัตโนมัติต่อ' >&2
      export AICC_BACKUP=0
    fi
  fi
fi
exec "$python" -u "$home/share_worker.py" "$@"
