#!/usr/bin/env bash
# Compatibility URL for saved installers. The vl profile selects the current model.
legacy() (
  set -Eeuo pipefail
  local tmp
  tmp="$(mktemp /tmp/aicc.XXXXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  export AICC_MODEL="vl" AICC_REF="${AICC_REF:-main}"
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$AICC_REF/runpod/install.sh" -o "$tmp"
  bash "$tmp" "$@"
)
legacy "$@"
