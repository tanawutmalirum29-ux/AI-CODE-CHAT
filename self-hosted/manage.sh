#!/usr/bin/env bash
set -euo pipefail
umask 077
export AICC_HOME="${AICC_HOME:-$HOME/.aicc}"
cd "$AICC_HOME"
services=$AICC_HOME/services
app=$AICC_HOME/current
repo=https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git
# Serialize lifecycle operations. Do not let daemon children inherit the lock.
exec 9>manage.lock
flock -w 10 9 || { echo "กำลังจัดการ Service อยู่"; exit 1; }
probe() { node "$app/self-hosted/probe.mjs" "$@"; }
setup() {
  mkdir -p "$services"
  for name in gateway watchdog tunnel; do
    dir="$services/$name"
    mkdir -p "$dir"
    touch "$dir/down"
    printf '#!%s\nexport AICC_HOME=%q\nexec bash "$AICC_HOME/current/self-hosted/service.sh" %q\n' \
      "$(command -v bash)" "$AICC_HOME" "$name" > "$dir/run.new"
    chmod 700 "$dir/run.new"
    mv -f "$dir/run.new" "$dir/run"
    # runsv also takes its own exclusive supervise/lock.
    if ! sv status "$dir" >/dev/null 2>&1; then
      nohup runsv "$dir" </dev/null >/dev/null 2>&1 9>&- &
      for i in {1..50}; do sv status "$dir" >/dev/null 2>&1 && break; sleep .1; done
      sv status "$dir" >/dev/null
    fi
  done
}
start() {
  setup
  if [[ -n ${TERMUX_VERSION:-} ]] || command -v termux-wake-lock >/dev/null; then
    termux-wake-lock || true
  fi
  sv up "$services/gateway"
  sv up "$services/watchdog"
  probe verify 110
}
stop() {
  if sv status "$services/gateway" 2>/dev/null | grep -q '^run:'; then
    if ! probe drain 540; then
      probe resume || true
      echo 'ยังมีงานอยู่ ยกเลิกการหยุด'
      return 1
    fi
  fi
  for name in watchdog tunnel gateway; do
    if sv status "$services/$name" >/dev/null 2>&1; then sv -w 15 force-stop "$services/$name"; fi
  done
}
backup() {
  mkdir -p backups
  backup_file="$AICC_HOME/backups/$(date +%Y%m%d-%H%M%S)-$$.tar.gz"
  files=(config.json credentials.json data)
  if [[ -f tunnel.token ]]; then files+=(tunnel.token); fi
  if [[ -f tunnel.json ]]; then files+=(tunnel.json); fi
  tar -czf "$backup_file" "${files[@]}"
  tar -tzf "$backup_file" >/dev/null
  echo "สำรองแล้ว $backup_file"
}
activate() {
  ln -s "$1" "$AICC_HOME/next-$$"
  mv -Tf "$AICC_HOME/next-$$" "$app"
}
update() {
  read -r version sha < <(node "$app/self-hosted/release.mjs")
  local old target
  old=$(readlink -f "$app")
  if [[ $(git -C "$old" rev-parse HEAD) == "$sha" ]]; then echo "รุ่นล่าสุด $version"; return; fi
  node -e 'const old=require("./current/package.json").version.split(".").map(Number);
    const v=process.argv[1].split(".").map(Number);
    const i=v.findIndex((n,i)=>n!==old[i]);
    if (i<0 || v[i]<old[i] || v[0]!==old[0]) process.exit(1)' "$version"
  target=$(mktemp -d "$AICC_HOME/releases/upgrade.XXXXXXXX")
  git clone -q --depth=1 --branch "v$version" --single-branch "$repo" "$target"
  [[ $(git -C "$target" rev-parse HEAD) == "$sha" ]]
  git -C "$target" fsck --no-dangling
  (cd "$target"
    npm ci --engine-strict --ignore-scripts --omit=dev --no-audit --no-fund
    node -e 'require("node:sqlite");if(require("./package.json").version!==process.argv[1])process.exit(1)' "$version"
    node --check self-hosted/gateway.mjs
    node --test test/self-hosted.test.mjs)
  stop
  trap 'start || true' EXIT
  backup
  # Do not admit traffic or provider calls before the candidate passes its
  # database probe. Recover interrupted validation on the next manual start.
  printf '%s\n%s\n' "$old" "$backup_file" > rollback
  touch validating
  activate "$target"
  sv up "$services/gateway"
  if node "$old/self-hosted/probe.mjs" validate 55; then
    rm -f validating rollback
    probe resume
    sv up "$services/watchdog"
    trap - EXIT
    probe verify 120
  else
    rollback
    echo 'ย้อนกลับไปรุ่นก่อนแล้ว' >&2
    return 1
  fi
}
rollback() {
  sv -w 15 force-stop "$services/gateway" || true
  mapfile -t previous < rollback
  activate "${previous[0]}"
  mv data "failed-data-$(date +%s)"
  tar -xzf "${previous[1]}"
  rm -f validating rollback
}
case ${1:-status} in
  start|repair|boot)
    if [[ -f validating ]]; then rollback; fi
    start ;;
  stop) stop; if command -v termux-wake-unlock >/dev/null; then termux-wake-unlock || true; fi ;;
  status) probe status ;;
  mobile)
    stop
    node --input-type=module -e 'import {read,write} from "./current/self-hosted/config.mjs";
      write("config.json",JSON.stringify({...JSON.parse(read("config.json")),wifiOnly:false}))'
    start ;;
  restart) stop; start ;;
  backup) stop; trap 'start' EXIT; backup ;;
  update) update ;;
  uninstall)
    stop
    for name in watchdog tunnel gateway; do sv exit "$services/$name" || true; done
    for file in "$HOME/.termux/boot/70-aicc" "${PREFIX:-$HOME/.local}/bin/aicc"; do
      if [[ -f $file ]] && grep -q 'AI-CODE-CHAT managed' "$file"; then rm -f "$file"; fi
    done
    if command -v termux-wake-unlock >/dev/null; then termux-wake-unlock || true; fi
    echo "ถอนบริการแล้ว เก็บข้อมูลและสำรองไว้ใน $AICC_HOME" ;;
  *) echo 'aicc start|stop|restart|status|repair|backup|update|uninstall'; exit 2 ;;
esac
