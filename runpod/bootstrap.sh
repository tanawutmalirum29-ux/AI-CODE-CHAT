#!/usr/bin/env bash
main() (
  set -Eeuo pipefail
  local tmp
  tmp="$(mktemp /tmp/aicc.XXXXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  # Keep the original default and positional ref/profile. Maintenance never starts a service.
  case "${1:-}" in
    --volume|--scan|--migrate) export AICC_MODEL="${1#--}" AICC_REF=main ;;
    *) export AICC_MODEL="${2:-image}" AICC_REF="${1:-main}" ;;
  esac
  export AICC_STORAGE="${AICC_STORAGE:-global}"
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$AICC_REF/runpod/install.sh" -o "$tmp"
  bash "$tmp"
)
main "$@"
