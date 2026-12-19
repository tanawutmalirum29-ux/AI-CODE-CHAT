#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
mountpoint -q /workspace && [[ -w /workspace && "$DIR" == /workspace/* ]] ||
  { echo 'ต้องติดตั้งบน Network Volume /workspace' >&2; exit 1; }
mkdir -p /workspace/runpod
exec flock -n -o -E 75 /workspace/runpod/image.lock "${PYTHON_BIN:-python3}" -u "$DIR/image_install.py"
