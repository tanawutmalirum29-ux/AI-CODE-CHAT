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

start_ollama() {
  local root="$1" pid i
  echo "กำลังเปิด Ollama เฉพาะใน Pod ที่ $OLLAMA_HOST"
  python3 "$AICC_HOME/port_cleanup.py" "${OLLAMA_HOST##*:}"
  nohup ollama serve >"$root/server.log" 2>&1 </dev/null 9>&- &
  pid=$!
  echo "$pid" > "$root/server.pid"
  for i in {1..60}; do
    kill -0 "$pid" 2>/dev/null || break
    if curl -q --noproxy '*' -fs --connect-timeout 1 --max-time 2 "http://$OLLAMA_HOST/api/tags" >/dev/null; then
      if [[ -n "${2:-}" ]]; then
        local fitted
        fitted="$(python3 "$AICC_HOME/bridge/chat_runtime.py" "${OLLAMA_HOST##*:}" "$2")"
        if [[ "$fitted" =~ ^[1-9][0-9]*$ && "$fitted" != "${OLLAMA_CONTEXT_LENGTH:-}" ]]; then
          # Restart only the temporary daemon we just launched, before serving traffic.
          kill -TERM "$pid"
          wait "$pid" || true
          export OLLAMA_CONTEXT_LENGTH="$fitted"
          start_ollama "$root"
          return
        fi
      fi
      echo "Ollama พร้อมแล้ว"
      return 0
    fi
    if (( i % 10 == 0 )); then echo "รอ Ollama ครั้งที่ $i/60"; fi
    sleep 1
  done
  echo "Ollama ไม่พร้อมที่ $OLLAMA_HOST ตรวจ $root/server.log" >&2
  return 1
}
