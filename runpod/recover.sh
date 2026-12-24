#!/usr/bin/env bash
recover_mali() (
  set -Eeuo pipefail
  case "${1:-duo}" in duo|qwen4) ;; *) echo 'ใช้ duo หรือ qwen4'; exit 2 ;; esac
  python3 - "${AICC_LOCAL_ROOT:-/opt/aicc}" "${1:-duo}" <<'PY'
import socket, sys
from pathlib import Path

try:
    with socket.socket(socket.AF_UNIX) as control:
        control.settimeout(360)
        control.connect(str(Path(sys.argv[1]) / "runpod/mali.sock"))
        control.sendall((sys.argv[2] + "\n").encode())
        ok = False
        for line in control.makefile("r", encoding="utf-8"):
            print(line.strip(), flush=True)
            ok = line.endswith("พร้อมใช้งาน\n") or line.startswith("มีงานอยู่")
        sys.exit(0 if ok else 1)
except OSError:
    sys.exit("ติดต่อ Bridge ใน Pod ไม่ได้ รุ่นเก่าต้องเปิดด้วย bootstrap รุ่นใหม่ก่อน ไม่มีการหยุดงานหรือลบข้อมูล")
PY
)
recover_mali "$@"
