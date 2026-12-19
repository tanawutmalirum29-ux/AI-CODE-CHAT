#!/usr/bin/env bash
main() {
  set -Eeuo pipefail
  local tmp
  tmp="$(mktemp)"
  trap 'rm -f "$tmp"' EXIT
  curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/story-bootstrap.sh -o "$tmp"
  bash "$tmp" 32B
}
main "$@"
