# Runtime replicas are materialized by storage.prepare. Do not let libraries refill a
# missing cache from a floating upstream revision or an inherited template path.
export XDG_CACHE_HOME="$AICC_LOCAL_ROOT/.cache"
export HF_HOME="$XDG_CACHE_HOME/huggingface" TORCH_HOME="$XDG_CACHE_HOME/torch"
export HF_HUB_CACHE="$HF_HOME/hub" HUGGINGFACE_HUB_CACHE="$HF_HOME/hub"
export TRANSFORMERS_CACHE="$HF_HOME/hub" MODELSCOPE_CACHE="$XDG_CACHE_HOME/modelscope"
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
export OLLAMA_NO_CLOUD=1

verify_media_store() {
  # Direct restarts must also use the store. Managed launches just verified the selected assets.
  unset AICC_COMFY_MODEL_PATHS
  if [[ -n "${AICC_STATUS:-}" ]]; then
    AICC_COMFY_MODEL_PATHS="$(python3 "$SCRIPT_DIR/prepare.py" --runtime)" || return 1
    export AICC_COMFY_MODEL_PATHS
  else
    local profile=image
    if [[ "${1:-}" == video ]]; then profile=video; fi
    AICC_DIRECT_MODELS=0 AICC_PROFILE="$profile" python3 -u "$SCRIPT_DIR/prepare.py" --stage
  fi
  unset AICC_RUNPOD_READ_KEY RUNPOD_API_KEY HF_TOKEN HUGGING_FACE_HUB_TOKEN
}
