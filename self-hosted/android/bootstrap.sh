#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $(uname -s) == Linux && -n ${PREFIX:-} && -x $PREFIX/bin/pkg && -x /system/bin/getprop && $HOME == "${PREFIX%/usr}/home" ]] || {
  echo "เปิด Termux บน Android ก่อนติดตั้ง"; exit 1; }
case $(uname -m) in aarch64|armv7l|armv8l|x86_64|i686) ;; *) echo 'CPU ไม่รองรับ'; exit 1;; esac
[[ $(id -u) != 0 && $HOME == /data/* ]] || { echo 'ติดตั้งใน HOME ส่วนตัวของ Termux โดยไม่ใช้ root'; exit 1; }
export AICC_HOME="$HOME/.aicc"
mkdir -p "$AICC_HOME/releases"
chmod 700 "$AICC_HOME"
free_kb=$(df -Pk "$HOME" | awk 'END{print $4}')
ram_kb=$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || true)
echo "Android $(/system/bin/getprop ro.build.version.release) · $(uname -m) · RAM ${ram_kb:-ไม่ทราบ} KiB · ว่าง $free_kb KiB"
(( free_kb >= 1048576 )) || { echo 'ต้องการพื้นที่ว่าง 1 GiB'; exit 1; }
if (( ${ram_kb:-0} < 3600000 )); then echo 'แนะนำ RAM 4 GB และโหมด Low Resource'; fi
pkg update -y
nodepkg=nodejs-lts
if dpkg -s nodejs 2>/dev/null | grep -q '^Status: install ok installed'; then nodepkg=nodejs; fi
# An older Termux bootstrap may already satisfy Node's unversioned libc++
# dependency while lacking std::__ndk1::__hash_memory. Explicitly request the
# runtime libraries in the same package transaction as Node.
runtime=(libc++ openssl c-ares libicu libsqlite zlib)
echo 'กำลังตรวจและอัปเดตไลบรารีของ Node.js ใน Termux'
pkg install -y "$nodepkg" "${runtime[@]}" npm git cloudflared runit util-linux curl coreutils tar gzip sed
for tool in node npm git sv runsv flock curl cloudflared; do command -v "$tool" >/dev/null; done
check_node_runtime() {
  node -e 'const db = new (require("node:sqlite").DatabaseSync)(":memory:"); db.exec("SELECT 1"); db.close()' && npm --version
}
if ! diagnostic=$(check_node_runtime 2>&1); then
  if [[ $diagnostic == *'CANNOT LINK EXECUTABLE'* || $diagnostic == *'cannot locate symbol'* ]]; then
    echo 'Node.js โหลดไลบรารีไม่ได้ กำลังซ่อมแพ็กเกจที่เกี่ยวข้องหนึ่งครั้ง'
    apt-get install -y --no-remove --reinstall "$nodepkg" "${runtime[@]}"
    if ! diagnostic=$(check_node_runtime 2>&1); then
      printf '%s\n' "$diagnostic" >&2
      echo 'ยังเปิด Node.js ไม่ได้ กรุณาตรวจแหล่งแพ็กเกจด้วย termux-change-repo แล้วรันคำสั่งติดตั้งเดิมอีกครั้ง' >&2
      exit 1
    fi
  else
    printf '%s\n' "$diagnostic" >&2
    exit 1
  fi
fi
echo "Node.js $(node --version) และ SQLite พร้อมใช้งาน"
cd "$AICC_HOME"
exec 8>install.lock
flock -n 8 || { echo 'มีตัวติดตั้งกำลังทำงาน'; exit 1; }
if [[ ! -e current ]]; then
  # An immutable release tag plus the release API commit, never a floating branch.
  version=1.63.3
  api=https://api.github.com/repos/tanawutmalirum29-ux/AI-CODE-CHAT
  sha=$(curl -fsS --retry 3 "$api/releases/tags/v$version" | node -e '
    const data=JSON.parse(require("fs").readFileSync(0,"utf8"));
    if(data.draft||data.prerelease||data.tag_name!=="v"+process.argv[1]||!/^[a-f0-9]{40}$/.test(data.target_commitish))process.exit(1);
    console.log(data.target_commitish)' "$version")
  target=$(mktemp -d "$AICC_HOME/releases/install.XXXXXXXX")
  git clone --depth=1 --branch "v$version" --single-branch https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git "$target"
  [[ $(git -C "$target" rev-parse HEAD) == "$sha" ]] || { echo 'SHA ไม่ตรงกับ Release'; exit 1; }
  git -C "$target" fsck --no-dangling
  (cd "$target"; npm ci --engine-strict --omit=dev --ignore-scripts --no-audit --no-fund; node --check self-hosted/gateway.mjs)
  ln -s "$target" current
fi
password= token= origin= mode=quick
if [[ ! -f credentials.json ]]; then
  read -rsp 'ตั้งรหัสผ่าน Admin 14–256 ตัวอักษร: ' password </dev/tty
  echo
  read -rsp 'ยืนยันรหัสผ่าน: ' confirm </dev/tty
  echo
  [[ ${#password} -ge 14 && ${#password} -le 256 ]] || { echo 'ใช้รหัสผ่าน 14–256 ตัวอักษร'; exit 1; }
  [[ $password == "$confirm" ]] || { echo 'รหัสผ่านไม่ตรงกัน'; exit 1; }
fi
if [[ ! -f config.json && ${AICC_OWNER_LINK:-} == ai-code-chat-android ]]; then
  mode=paired
  echo 'จับคู่กับ ai-code-chat.tanawutmalirum29.workers.dev ผ่าน HTTPS สำหรับเจ้าของเว็บเท่านั้น'
  read -rsp 'รหัสแอดมินเว็บเดิมเพื่ออนุญาต Tunnel (ไม่บันทึก): ' token </dev/tty
  echo
elif [[ ! -f config.json ]]; then
  echo 'มีโดเมนใน Cloudflare ให้ใส่ชื่อใหม่ เช่น phone.example.com แล้วอนุญาตผ่านเบราว์เซอร์'
  echo 'พิมพ์ token หากมี Named Tunnel อยู่แล้ว หรือกด Enter เพื่อทดลองใช้ URL ชั่วคราว'
  read -rp 'ชื่อเว็บไซต์: ' choice </dev/tty
  if [[ -n $choice && $choice != token ]]; then
    mode=managed
    hostname=${choice#https://}
    hostname=${hostname%/}
    [[ $hostname =~ ^[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}$ && $hostname != *..* ]] || { echo 'ชื่อเว็บไซต์ไม่ถูกต้อง'; exit 1; }
    origin=https://$hostname
    (
      # Isolate cloudflared login from any certificate the user already owns.
      export HOME="$AICC_HOME/connector"
      mkdir -p "$HOME"
      if [[ ! -s $HOME/.cloudflared/cert.pem ]]; then
        echo 'เปิดลิงก์ Cloudflare ที่แสดง แล้วเลือกโดเมนที่ตรงกับชื่อเว็บไซต์'
        cloudflared tunnel login
      fi
      if [[ ! -s $AICC_HOME/tunnel.json ]]; then
        name="aicc-$(node -p 'require("crypto").randomBytes(6).toString("hex")')"
        cloudflared tunnel create --credentials-file "$AICC_HOME/tunnel.json" "$name"
      fi
      uuid=$(node -p 'require(process.env.AICC_HOME+"/tunnel.json").TunnelID')
      cloudflared tunnel route dns "$uuid" "$hostname"
      # Keep only the single tunnel's credential after provisioning.
      rm -f "$HOME/.cloudflared/cert.pem"
    )
  elif [[ $choice == token ]]; then
    mode=named
    AICC_PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
    export AICC_PORT
    echo "เปิด https://one.dash.cloudflare.com/ → Networks → Connectors → Cloudflare Tunnels"
    echo "สร้าง Cloudflared Tunnel ส่วนตัว แล้วเพิ่ม Published application route → HTTP 127.0.0.1:$AICC_PORT"
    echo "ใช้ subdomain ว่าง เช่น phone.example.com อย่าทับ DNS ของเว็บเดิม"
    read -rp 'URL เช่น https://phone.example.com: ' origin </dev/tty
    read -rsp 'วางเฉพาะ Token หลัง --token จาก Dashboard: ' token </dev/tty
    echo
  fi
fi
printf '%s\n%s\n' "$password" "$token" | node current/self-hosted/init.mjs "$mode" "${origin%/}"
unset token password confirm
mkdir -p "$HOME/.termux/boot"
for file in "$PREFIX/bin/aicc" "$HOME/.termux/boot/70-aicc"; do
  if [[ -e $file ]] && ! grep -q 'AI-CODE-CHAT managed' "$file"; then
    echo "มีไฟล์อื่นใช้ชื่อ $file อยู่ จึงไม่เขียนทับ"; exit 1
  fi
done
printf '#!%s/bin/bash\n# AI-CODE-CHAT managed\nexec bash "$HOME/.aicc/current/self-hosted/manage.sh" "$@"\n' "$PREFIX" > "$PREFIX/bin/aicc"
printf '#!%s/bin/bash\n# AI-CODE-CHAT managed\numask 077\naicc boot > "$HOME/.aicc/boot.log" 2>&1\n' "$PREFIX" > "$HOME/.termux/boot/70-aicc"
chmod 700 "$PREFIX/bin/aicc" "$HOME/.termux/boot/70-aicc"
echo 'เปิด Termux:Boot หนึ่งครั้ง อนุญาต Auto Start, Background และแบตเตอรี่แบบไม่จำกัดให้ Termux และ Termux:Boot'
echo 'URL ทดลองจะเปลี่ยนเมื่อ Tunnel เปิดใหม่ ดูด้วย aicc status'
exec 8>&-
# The first 1.63.0 launcher compared a symlink to the real path and
# could skip the release check. Upgrade it through the regular backup flow.
if [[ $(node -p 'require("./current/package.json").version') == 1.63.0 ]]; then
  bash -c "$(sed 's|node "$app/self-hosted/release.mjs"|node "$(readlink -f "$app/self-hosted/release.mjs")"|' current/self-hosted/manage.sh)" aicc update
fi
aicc start
echo 'ตรวจ HTTPS และหน้าเว็บแล้ว เข้าด้วย admin และรหัสที่ตั้งไว้'
