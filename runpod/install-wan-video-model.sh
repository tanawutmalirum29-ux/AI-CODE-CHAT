#!/usr/bin/env bash
# Download the official Comfy-Org Wan 2.2 TI2V-5B files to the persistent RunPod volume.
# This is an explicit one-time step; start.sh never downloads weights automatically.
set -Eeuo pipefail
IFS=$'\n\t'

ROOT="${COMFYUI_PATH:-/workspace/ComfyUI}"
MODELS="$ROOT/models"
[[ -d /workspace && -w /workspace ]] || { echo "ERROR: /workspace Network Volume must be mounted and writable" >&2; exit 1; }
mountpoint -q /workspace || { echo "ERROR: /workspace is not a mounted Network Volume" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "ERROR: curl is required" >&2; exit 1; }
[[ -d "$ROOT" ]] || { echo "ERROR: ComfyUI not found at $ROOT; run runpod/setup.sh first" >&2; exit 1; }

available="$(df -Pk /workspace | awk 'NR==2 {print $4}')"
required=$((18 * 1024 * 1024))
(( available >= required )) || { echo "ERROR: at least 18 GiB free is required on /workspace" >&2; exit 1; }

download_model() {
  local relative="$1" url="$2" min_bytes="$3"
  local target="$MODELS/$relative" partial="$MODELS/$relative.part"
  mkdir -p "$(dirname "$target")"
  if [[ -f "$target" ]] && (( $(stat -c '%s' "$target") >= min_bytes )); then
    echo "Already present: $relative"
    return
  fi
  [[ ! -e "$target" ]] || { echo "ERROR: incomplete existing file at $target; remove it manually before retrying" >&2; exit 1; }
  echo "Downloading: $relative"
  curl --fail --location --retry 5 --retry-all-errors --continue-at - --output "$partial" "$url"
  local size
  size="$(stat -c '%s' "$partial")"
  (( size >= min_bytes )) || { echo "ERROR: downloaded file is too small ($relative); keeping .part for diagnosis" >&2; exit 1; }
  mv -- "$partial" "$target"
  chmod 0644 "$target"
}

download_model "diffusion_models/wan2.2_ti2v_5B_fp16.safetensors" \
  "https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors" \
  "$((8 * 1024 * 1024 * 1024))"
download_model "text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors" \
  "https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors" \
  "$((5 * 1024 * 1024 * 1024))"
download_model "vae/wan2.2_vae.safetensors" \
  "https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/vae/wan2.2_vae.safetensors" \
  "$((1 * 1024 * 1024 * 1024))"

echo "Wan 2.2 TI2V-5B files are in ComfyUI's model folders. No service was restarted."
