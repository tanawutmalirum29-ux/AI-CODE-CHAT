#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
root="$AICC_LOCAL_ROOT/coder"
public="$1" local_port="$2" model="$3"
source "$AICC_HOME/create-venv.sh"
py="$root/gateway-env/bin/python"
if [[ ! -x "$py" ]] || ! "$py" -c 'import fastapi,uvicorn,httpx,segno' >/dev/null 2>&1; then
  create_local_venv python3 "$root/gateway-env"
  "$py" -m pip install --quiet 'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'httpx>=0.27,<1' 'segno==1.6.6'
fi
nohup "$py" "$AICC_HOME/coder_gateway.py" "$public" "$local_port" "$model" >"$root/gateway.log" 2>&1 </dev/null &
pid=$!
echo "$pid" >"$AICC_LOCAL_ROOT/runpod/pids/coder-gateway.pid"
"$py" - "$public" "$model" "$pid" <<'PY'
import json, os, sys, time
from pathlib import Path
import pod_ports
from bridge.pod_pair import Pairing
port, model, pid = int(sys.argv[1]), sys.argv[2], int(sys.argv[3])
pod = os.environ["RUNPOD_POD_ID"]
root = Path(os.environ["AICC_LOCAL_ROOT"])
host = f"{pod}-{port}.proxy.runpod.net"
key = (root / "coder/local.key").read_text().strip()
for _ in range(15):
    os.kill(pid, 0)
    try:
        pod_ports.request(host, "/v1/models")
    except RuntimeError as exc:
        if str(exc) == "HTTP 401":
            break
    except OSError:
        pass
    time.sleep(2)
else:
    raise SystemExit("Coder HTTP ยังไม่พร้อม • ตรวจพอร์ตและ gateway.log")
rows = json.loads(pod_ports.request(host, "/v1/models", key))["data"]
if model not in {r["id"] for r in rows}:
    raise SystemExit("ไม่พบโมเดล Coder บน HTTP Proxy")
print(f"URL     https://{host}/v1\nAPI Key {key}", flush=True)
Pairing(pod, port, "chat", root=root).issue(terminal=True)
PY
