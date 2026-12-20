#!/usr/bin/env bash
# Start only after a successful local Ollama inference check.
set -Eeuo pipefail
umask 077
root=/workspace/runpod/chat-gateway
port="$1"
local_port="$2"
model="$3"
raw=https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod
mkdir -p "$root"
[[ "$(realpath "$root")" == "$root" ]] || exit 1
curl -fsSL --retry 3 "$raw/bridge/pod_pair.py" -o "$root/pod_pair.py"
curl -fsSL --retry 3 "$raw/pod_chat.py" -o "$root/pod_chat.py"
python3 -m venv "$root/venv"
py="$root/venv/bin/python"
"$py" -m pip install --quiet 'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'httpx>=0.27,<1' 'segno==1.6.6'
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
print(f"QR PNG  /workspace/RunPod-{port}.png (10 min)\nRenew   bash /workspace/runpod/new-qr-{port}.sh")
print(f"URL     {url}\nAPI Key {key}")
PY
