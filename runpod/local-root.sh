# The managed checkout always lives in LOCAL/runpod/source/runpod.
if [[ "$SCRIPT_DIR" == */runpod/source/runpod ]]; then
  export AICC_LOCAL_ROOT="${SCRIPT_DIR%/runpod/source/runpod}"
fi
export AICC_LOCAL_ROOT="${AICC_LOCAL_ROOT:-/opt/aicc}"
[[ "$(realpath -m "$AICC_LOCAL_ROOT")" == "$AICC_LOCAL_ROOT" &&
   "$SCRIPT_DIR" == "$AICC_LOCAL_ROOT"/* &&
   "$(stat -c %d "$AICC_LOCAL_ROOT")" == "$(stat -c %d /)" ]] ||
  { echo 'ใช้ runpod/install.sh เพื่อย้าย runtime ไปที่ดิสก์ใน Pod' >&2; exit 1; }
