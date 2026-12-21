# Sourced in the installer subprocess. Keep /health alive until the API takes the port.
monitor_install() {
  local parent=$BASHPID
  python3 "$AICC_HOME/prepare.py" --monitor "$1" "$parent" &
  monitor_pid=$!
}
handoff_api() {
  kill -TERM "$monitor_pid" 2>/dev/null || true
  wait "$monitor_pid" || true
}
