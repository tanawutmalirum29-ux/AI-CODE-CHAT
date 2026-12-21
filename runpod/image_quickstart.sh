#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
if [[ -z "${AICC_HOME:-}" ]]; then exec bash "$DIR/install.sh" image; fi
exec flock -n -o -E 75 "$AICC_LOCAL_ROOT/runpod/image.lock" "${PYTHON_BIN:-python3}" -u "$DIR/image_install.py"
