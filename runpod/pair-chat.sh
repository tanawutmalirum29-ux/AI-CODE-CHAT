#!/usr/bin/env bash
# Check the selected model through the authenticated local and public APIs.
set -Eeuo pipefail
umask 077
root=$AICC_LOCAL_ROOT/runpod/chat-gateway
port="$1"
local_port="$2"
model="$3"
mkdir -p "$root"
[[ "$(realpath "$root")" == "$root" ]] || exit 1
cp "$AICC_HOME/bridge/mali_watch.py" "$AICC_HOME/bridge/errors.py" "$AICC_HOME/bridge/mali_process.py" "$AICC_HOME/bridge/gpu_control.py" "$AICC_HOME/bridge/resource_manager.py" "$AICC_HOME/bridge/mali_config.py" "$AICC_HOME/bridge/chat_jobs.py" "$AICC_HOME/bridge/chat_runtime.py" "$AICC_HOME/bridge/pod_pair.py" "$AICC_HOME/pod_chat.py" "$root/"
echo "เตรียม Chat Gateway และตรวจแพ็กเกจสำหรับ HTTP $port"
py="$root/venv/bin/python"
source "$AICC_HOME/create-venv.sh"
source "$AICC_HOME/runtime-cache.sh"
stamp="$(python3 -V)-$(sha256sum "$AICC_HOME/pair-chat.sh" | cut -d' ' -f1)"
if [[ ! -e "$root/venv" ]]; then runtime_restore chat-env "$root/venv" "$stamp" || true; fi
if [[ ! -x "$py" || ! -f "$root/venv/.installed" || "$(<"$root/venv/.installed")" != "$stamp" ]] ||
   ! "$py" -m pip check; then
  create_local_venv python3 "$root/venv"
  "$py" -m pip install --quiet 'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'httpx>=0.27,<1' 'segno==1.6.6'
  "$py" -m pip check
  printf '%s\n' "$stamp" > "$root/venv/.installed"
fi
runtime_save chat-env "$root/venv" "$stamp"
python3 "$AICC_HOME/port_cleanup.py" "$port"
nohup "$py" "$root/pod_chat.py" "$port" "$local_port" "$model" > "$root/server.log" 2>&1 </dev/null &
pid=$!
echo "$pid" > "$root/server.pid"
"$py" - "$port" "$root" "$pid" "$model" <<'PY'
import os, sys, time, httpx
from pathlib import Path
port, root, pid, model = sys.argv[1:]
url = f"https://{os.environ['RUNPOD_POD_ID']}-{port}.proxy.runpod.net/v1"
with httpx.Client(timeout=8, trust_env=False, follow_redirects=False) as client:
    targets = [("Gateway ใน Pod", f"http://127.0.0.1:{port}/v1")]
    if os.environ.get("AICC_SHARE") != "1":
        targets.append(("Runpod HTTP Proxy", url))
    for label, base in targets:
        print(f"ตรวจ {label} พอร์ต {port}", flush=True)
        for attempt in range(15):
            try:
                os.kill(int(pid), 0)
            except ProcessLookupError:
                raise SystemExit(f"Gateway หยุดทำงาน ตรวจ {root}/server.log")
            try:
                response = client.get(base + "/models")
                if response.status_code == 401 and response.json().get("detail") == "Invalid API key":
                    break
                reason = f"HTTP {response.status_code}"
            except (httpx.HTTPError, ValueError, AttributeError) as exc:
                reason = type(exc).__name__
            if attempt in (2, 7):
                print(f"ยังรอ {label} พอร์ต {port} — {reason}", flush=True)
            time.sleep(2)
        else:
            raise SystemExit(f"{label} พอร์ต {port} ไม่ผ่าน ({reason}) ตรวจ Connect → HTTP services และ {root}/server.log")
        key = (Path(root) / "api.key").read_text().strip()
        response = client.get(base + "/models", headers={"Authorization": "Bearer " + key})
        if response.status_code != 200:
            raise SystemExit(f"{label} พอร์ต {port} ตรวจโมเดลไม่ผ่าน HTTP {response.status_code}")
        if model not in {m.get("id") for m in response.json()["data"]}:
            raise SystemExit(f"{label} ไม่พบโมเดลที่เลือก")
if os.environ.get("AICC_SHARE") != "1":
    print(f"URL     {url}\nAPI Key {key}")
PY
