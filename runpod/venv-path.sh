# Sourced by setup, start and update-bridge. Only setup creates a local root.
VENV_DIR="$STORAGE_PATH/venvs"
local_root=/opt/runpod-image-venvs
if [[ -z "${AICC_LOCAL_ROOT:-}" && ${1:-} == prepare && ! -e "$local_root" && ! -f "$VENV_DIR/comfyui/.installed" &&
      ! -f "$VENV_DIR/bridge/.installed" && -w /opt ]]; then
  free_kib="$(df -Pk /opt | awk 'END {print $4}')" || free_kib=0
  if (( free_kib >= 10 * 1024 * 1024 )); then
    mkdir -m 700 "$local_root" || echo "ใช้ venv บน Volume ต่อ" >&2
  fi
fi
if [[ -z "${AICC_LOCAL_ROOT:-}" && -d "$local_root" && ! -L "$local_root" && -O "$local_root" && -w "$local_root" ]]; then
  VENV_DIR="$local_root"
fi
COMFY_VENV="$VENV_DIR/comfyui"
BRIDGE_VENV="$VENV_DIR/bridge"
