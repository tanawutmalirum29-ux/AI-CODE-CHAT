# Sourced by the chat, Studio and FaceFusion installers.
create_local_venv() {
  local interpreter="$1" dest="$2" tools="$AICC_LOCAL_ROOT/venvs/tools"
  shift 2
  [[ "$(realpath -m "$dest")" == "$dest" && "$dest" == "$AICC_LOCAL_ROOT"/* ]] || return 1
  if [[ -d "$dest" && ! -x "$dest/bin/python" ]] ||
     [[ -x "$dest/bin/python" && "$("$dest/bin/python" -V 2>&1)" != "$("$interpreter" -V)" ]]; then
    mv "$dest" "$dest.previous.$(date +%s%N)"
  fi
  if ! "$interpreter" -m venv "$@" "$dest"; then
    echo "template ไม่มี ensurepip ใช้ virtualenv"
    "$interpreter" -m pip install --target "$tools" virtualenv
    PYTHONPATH="$tools" "$interpreter" -m virtualenv "$@" "$dest"
  fi
}
