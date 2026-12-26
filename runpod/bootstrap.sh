#!/usr/bin/env bash
main() (
  set -Eeuo pipefail
  export AICC_ORDER="$(date +%s%N)"
  export AICC_BOOT_TIME="$(date +%s)"
  local tmp
  tmp="$(mktemp /tmp/aicc.XXXXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  # Old --share commands migrate to private QR access.
  local args=() qr=() arg storage="" options=()
  for arg in "$@"; do
    case "$arg" in
      --context=*|--verify-full|--rebuild|--no-runtime-cache|--direct-models|--replica-models|--reclaim-port|--re-pair) options+=("$arg") ;;
      --share) echo "ยกเลิก Share แล้ว ใช้ QR ส่วนตัวแทน" >&2; qr=(--qr) ;;
      --qr) qr=(--qr) ;;
      --local|--global|--network|--auto)
        [[ -z "$storage" ]] || { echo 'เลือกพื้นที่เก็บเพียงแบบเดียว' >&2; exit 2; }
        storage=local
        if [[ "$arg" != --local ]]; then echo "เลิกใช้ตัวเลือก $arg — ใช้ Pod Disk เท่านั้น" >&2; fi ;;
      *) args+=("$arg") ;;
    esac
  done
  set -- "${args[@]}"
  if (( $# > 2 )); then echo 'ระบุชุด AI ครั้งละชุด' >&2; exit 2; fi
  export AICC_STORAGE=local AICC_POD_DISK_ONLY=1 AICC_DIRECT_MODELS=0 AICC_WORKSPACE_QR=0
  case "${1:-}" in
    --volume|--migrate|volume|migrate) echo "เลิกใช้การตรวจ/ย้าย Volume แล้ว ไม่แตะไฟล์เดิม" >&2; exit 2 ;;
    --scan|--clean-retired) export AICC_MODEL="${1#--}" AICC_REF=main ;;
    14|14B|32|32B|vl|mali4|mali4u|mali17|mali06) echo 'ชุดแชทนี้เลิกใช้แล้ว ใช้ qwen4 หรือ duo' >&2; exit 2 ;;
    movie-image|movie-video|image|video|wan|duo|combo|qwen4|coder|coder14|coder30|coder48|hyperswap|sulphur|4|5|6|7|8|9|10|11|volume|scan|migrate|clean-retired)
      if (( $# == 1 )); then export AICC_MODEL="$1" AICC_REF="${AICC_REF:-main}"; else export AICC_REF="$1" AICC_MODEL="$2"; fi ;;
    --*) echo 'ไม่รู้จักตัวเลือกการติดตั้ง' >&2; exit 2 ;;
    *)
      if [[ ( -n "$storage" || ${#qr[@]} == 1 ) && $# -lt 2 ]]; then
        export AICC_MODEL="${1:-${AICC_MODEL:-image}}" AICC_REF=main
      else
        export AICC_MODEL="${2:-image}" AICC_REF="${1:-main}"
      fi ;;
  esac
  export AICC_STORAGE=local
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$AICC_REF/runpod/install.sh" -o "$tmp"
  bash "$tmp" "${qr[@]}" "${options[@]}"
)
main "$@"
