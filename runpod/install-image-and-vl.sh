#!/usr/bin/env bash
main() (
  set -Eeuo pipefail
  tmp="$(mktemp)"
  trap 'rm -f "$tmp"' EXIT
  curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh -o "$tmp"
  bash "$tmp" main combo
)
main "$@"
