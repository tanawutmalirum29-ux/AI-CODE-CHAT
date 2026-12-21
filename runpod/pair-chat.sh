#!/usr/bin/env bash
# Start only after a successful local Ollama inference check.
set -Eeuo pipefail
umask 077
root=$AICC_LOCAL_ROOT/runpod/chat-gateway
port="$1"
local_port="$2"
model="$3"
mkdir -p "$root"
[[ "$(realpath "$root")" == "$root" ]] || exit 1
cp "$AICC_HOME/bridge/pod_pair.py" "$AICC_HOME/pod_chat.py" "$root/"
py="$root/venv/bin/python"
source "$AICC_HOME/create-venv.sh"
stamp="$(python3 -V)-$(sha256sum "$AICC_HOME/pair-chat.sh" | cut -d' ' -f1)"
if [[ ! -x "$py" || ! -f "$root/venv/.installed" || "$(<"$root/venv/.installed")" != "$stamp" ]] ||
   ! "$py" -m pip check; then
  create_local_venv python3 "$root/venv"
  "$py" -m pip install --quiet 'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'httpx>=0.27,<1' 'segno==1.6.6'
  "$py" -m pip check
  printf '%s\n' "$stamp" > "$root/venv/.installed"
fi
nohup "$py" "$root/pod_chat.py" "$port" "$local_port" "$model" > "$root/server.log" 2>&1 </dev/null &
pid=$!
echo "$pid" > "$root/server.pid"
"$py" - "$port" "$root" <<'PY'
import os, sys, time, httpx
from pathlib import Path
port, root = sys.argv[1:]
url = f"https://{os.environ['RUNPOD_POD_ID']}-{port}.proxy.runpod.net/v1"
with httpx.Client(timeout=8, trust_env=False, follow_redirects=False) as client:
    for base in [f"http://127.0.0.1:{port}/v1", url]:
        for attempt in range(15):
            try:
                if client.get(base + "/models").status_code == 401:
                    break
            except httpx.HTTPError:
                pass
            time.sleep(2)
        else:
            raise SystemExit(f"Check HTTP port {port} on RunPod and {root}/server.log")
        key = (Path(root) / "api.key").read_text().strip()
        response = client.get(base + "/models", headers={"Authorization": "Bearer " + key})
        response.raise_for_status()
        if not response.json()["data"]:
            raise SystemExit("No chat models")
print(f"URL     {url}\nAPI Key {key}")
PY
"$py" "$root/pod_pair.py" "$port" chat
