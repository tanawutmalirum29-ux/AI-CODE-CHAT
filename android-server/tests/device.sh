#!/usr/bin/env bash
set -Eeuo pipefail
pkg=dev.aicc.server.preview
diagnose() {
  adb exec-out screencap -p > dashboard.png || true
  adb shell 'logcat -d -b crash -t 30' || true
  adb shell 'ps -A | grep -E "aicc|libnode"' || true
  adb shell run-as "$pkg" ls -al no_backup/state || true
}
trap diagnose ERR
adb shell wm dismiss-keyguard
adb install -r -g "${1:?preview apk}"
adb shell am start -W -n "$pkg/dev.aicc.server.Dashboard"
tap() {
  local xy
  for attempt in {1..10}; do
    adb shell uiautomator dump /data/local/tmp/aicc.xml >/dev/null || continue
    xy=$(adb exec-out cat /data/local/tmp/aicc.xml | python3 -c '
import sys, re, xml.etree.ElementTree as et
for el in et.parse(sys.stdin).iter("node"):
    if el.get("text") == sys.argv[1] and el.get("enabled") == "true":
        l,t,r,b = map(int, re.findall(r"\d+", el.get("bounds")))
        print((l+r)//2, (t+b)//2)
        break' "$1")
    if [[ -n "$xy" ]]; then adb shell input tap $xy; return; fi
    sleep 2
  done
  echo "Cannot find enabled control: $1" >&2
  return 1
}
tap 'เริ่มเซิร์ฟเวอร์'
for attempt in {1..60}; do
  if adb shell run-as "$pkg" test -f no_backup/state/config.json; then break; fi
  sleep 1
done
port=$(adb exec-out run-as "$pkg" cat no_backup/state/config.json | python3 -c 'import sys,json; print(json.load(sys.stdin)["port"])')
forward=$(adb forward tcp:0 tcp:"$port")
trap 'adb forward --remove tcp:"$forward"' EXIT
check() {
  curl --fail --silent --max-time 5 -H "Host: 127.0.0.1:$port" "http://127.0.0.1:$forward/admin/coding" |
    grep 'name="app-version"' >/dev/null
}
ready() {
  for attempt in {1..60}; do if check; then return; fi; sleep 1; done
  echo 'Phone gateway did not become ready' >&2
  return 1
}
ready
sleep 7
adb exec-out screencap -p > dashboard.png
host_pid=$(adb shell pidof "$pkg")
test -n "$host_pid"
adb shell input keyevent KEYCODE_HOME
adb shell input keyevent KEYCODE_SLEEP
sleep 15
adb shell dumpsys power > power.txt
grep -E 'mWakefulness=(Asleep|Dozing)' power.txt
# dumpsys also keeps a historical ACQ/REL log after release.
active_lock="^[[:space:]]*PARTIAL_WAKE_LOCK[[:space:]]+'aicc:server'"
grep -E "$active_lock" power.txt
test "$(adb shell pidof "$pkg")" = "$host_pid"
check
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell am start -W -n "$pkg/dev.aicc.server.Dashboard"
tap 'เริ่มใหม่'
sleep 4
ready
tap 'หยุดเซิร์ฟเวอร์'
for attempt in {1..20}; do
  adb shell dumpsys power > power.txt
  if ! check && ! grep -Eq "$active_lock" power.txt; then echo 'Android lifecycle OK'; exit 0; fi
  sleep 1
done
diagnose
exit 1
