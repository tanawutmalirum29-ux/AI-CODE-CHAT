#!/usr/bin/env bash
script="${BASH_SOURCE[0]:-}"
main() (
  set -Eeuo pipefail
  umask 077
  if [[ -z "${AICC_HOME:-}" ]]; then
    export AICC_MODEL=image
    if [[ -n "$script" ]]; then
      exec bash "$(dirname -- "$script")/install.sh" "$@"
    fi
    local tmp
    tmp="$(mktemp /tmp/aicc.XXXXXXXX)"
    trap 'rm -f "$tmp"' EXIT
    curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh -o "$tmp"
    bash "$tmp" "$@"
    exit $?
  fi
  exec flock -n -o -E 75 "$AICC_LOCAL_ROOT/runpod/image.lock" "${PYTHON_BIN:-python3}" -u "$AICC_HOME/image_install.py"
)
main "$@"
