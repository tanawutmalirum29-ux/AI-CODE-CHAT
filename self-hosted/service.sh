#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$AICC_HOME/current"
service=$1
stamp="$AICC_HOME/$service.start"
now=$(date +%s)
if [[ -r "$stamp" ]]; then
  read -r last delay < "$stamp" || true
  if (( now - ${last:-0} < 60 )); then
    delay=$(( ${delay:-1} * 2 ))
    (( delay <= 60 )) || delay=60
    sleep "$delay"
  else delay=1; fi
else delay=1; fi
echo "$(date +%s) $delay" > "$stamp"
case "$service" in
  gateway) exec node self-hosted/gateway.mjs ;;
  tunnel)
    read -r mode port metrics < <(node -e 'const c=require(process.env.AICC_HOME+"/config.json");console.log(c.tunnel,c.port,c.metrics)')
    export HOME="$AICC_HOME/connector"
    mkdir -p "$HOME"
    args=(tunnel --no-autoupdate --metrics "127.0.0.1:$metrics" --protocol http2)
    if [[ $mode == managed ]]; then
      uuid=$(node -p 'require(process.env.AICC_HOME+"/tunnel.json").TunnelID')
      exec cloudflared "${args[@]}" run --credentials-file "$AICC_HOME/tunnel.json" --url "http://127.0.0.1:$port" "$uuid"
    elif [[ $mode == named ]]; then
      exec cloudflared "${args[@]}" run --token-file "$AICC_HOME/tunnel.token"
    elif [[ $mode == quick ]]; then
      rm -f "$AICC_HOME/quick.url"
      # Keep only the random public URL. Never persist connector output.
      exec cloudflared "${args[@]}" --url "http://127.0.0.1:$port" \
        2> >(sed -unE '/api\.trycloudflare\.com/d; s%.*(https://[a-z0-9-]+\.trycloudflare\.com).*%\1%p' > "$AICC_HOME/quick.url")
    fi
    exit 1 ;;
  watchdog)
    failures=0
    while sleep 15; do
      if curl -fsS --max-time 6 --unix-socket "$AICC_HOME/control.sock" http://localhost/status >/dev/null; then
        failures=0
      else
        failures=$((failures+1))
        if (( failures >= 4 )); then
          sv -w 12 force-restart "$AICC_HOME/services/gateway" || true
          failures=0
        fi
      fi
    done ;;
esac
