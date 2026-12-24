import os
from pathlib import Path
import subprocess

def test_bootstrap_forwards_runtime_options(tmp_path):
    script = Path(__file__).with_name("bootstrap.sh")
    curl = tmp_path / "curl"
    curl.write_text("""#!/bin/bash
while [[ $# -gt 0 ]]; do
  if [[ "$1" == -o ]]; then
    cat > "$2" <<'EOF'
printf '%s\\n' "$AICC_MODEL" "$AICC_STORAGE" "$@"
EOF
    exit 0
  fi
  shift
done
exit 1
""")
    curl.chmod(0o755)
    env = dict(os.environ, PATH=str(tmp_path)+":"+os.environ["PATH"])
    for profile in ("qwen4","coder","coder14","coder30","coder48","image","duo","video","sulphur","hyperswap"):
        result = subprocess.check_output(["bash", str(script), "--global", "--verify-full", "--rebuild", "--share", "--qr", profile], env=env, text=True)
        assert result.splitlines() == [profile,"local","--share","--qr","--verify-full","--rebuild"]
