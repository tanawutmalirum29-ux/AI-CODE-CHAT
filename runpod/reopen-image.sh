#!/usr/bin/env bash
# A second terminal can restore HTTP access while the existing image worker
# keeps its installer lock, loaded model and outbound registration.
set -euo pipefail
umask 077
root="${AICC_LOCAL_ROOT:-/opt/aicc}"
export AICC_LOCAL_ROOT="$root" AICC_WORKSPACE_QR=0
cd "$root/runpod/source/runpod"
export AICC_HOME="$PWD" AICC_RUN_ID="$BASHPID-$(date +%s%N)"
python="$root/venvs/bridge/bin/python"
[[ -x "$python" && -f .env ]] || { echo 'ไม่พบพู่กันที่ติดตั้งไว้ใน Pod นี้' >&2; exit 1; }
exec "$python" -Bu - <<'PY'
import os
import re
import signal
import sys
import time
from pathlib import Path

import pod_ports
import port_cleanup
from share_backup import listener
from share_worker import LocalAPI, local_key

root = Path(os.environ["AICC_LOCAL_ROOT"])
pod = os.environ.get("RUNPOD_POD_ID", "")
if not re.fullmatch(r"[a-z0-9][a-z0-9-]{4,55}", pod):
    raise SystemExit("เปิด Terminal ใน RunPod ที่กำลังแชร์พู่กัน")
port = pod_ports.port_number(os.environ.get("AICC_PORT") or "8001")
config = Path(".env").read_text()
match = re.search(r"^IMAGE_PORT=(\d+)$", config, re.M)
comfy = re.search(r"^COMFYUI_PORT=(\d+)$", config, re.M)
if not match or port in (22, 8888) or (comfy and port == int(comfy[1])):
    raise SystemExit("ตรวจพอร์ตของพู่กันและ AICC_PORT เลือก HTTP ที่แยกจากบริการภายใน")
api = LocalAPI("image", int(match[1]), local_key(root, "image"))
try:
    api.check()
except Exception:
    raise SystemExit("พู่กันยังไม่ตอบ /v1/models ตรวจว่า Bridge เปิดอยู่หรือรอให้เริ่มเสร็จ")
if port == api.port:
    raise SystemExit(f"พู่กันเปิดพอร์ต {port} เองอยู่แล้ว เลือกพอร์ต HTTP สำรองด้วย AICC_PORT")
print(f"พู่กันพร้อมแล้ว กำลังคืนพอร์ต HTTP {port} และออก QR ใหม่")
# The original --share installer bypassed takeover. Support that checkout
# without replacing any files or starting a second outbound session.
os.environ.pop("AICC_SHARE", None)
port_cleanup.ensure_free(port)
os.environ["AICC_SHARE"] = "1"
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
try:
    with listener(api, root, pod, port) as server:
        print("เปิด Terminal นี้ค้างไว้ ใช้ URL กับ API Key หรือสแกน QR ด้านบน")
        while not server.should_exit:
            time.sleep(2)
except KeyboardInterrupt:
    pass
except Exception as exc:
    raise SystemExit(f"เปิดทางเข้าไม่สำเร็จ ({type(exc).__name__}) ตรวจ Connect → HTTP services → {port} แล้วลองอีกครั้ง")
PY
