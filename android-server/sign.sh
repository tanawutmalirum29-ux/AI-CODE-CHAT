#!/usr/bin/env bash
# Release signing runs on a separate runner after validation. Never enable tracing.
set -euo pipefail
set +x
umask 077
cd "$(dirname "$0")/.."
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME}}
export PATH="$sdk/build-tools/35.0.0:$PATH"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
case "${1:?flavor}" in
  preview)
    export STORE_PASS=$(openssl rand -hex 24)
    keytool -genkeypair -alias aicc -keyalg RSA -keysize 2048 -validity 30 -dname 'CN=AICC test only' \
      -storetype PKCS12 -keystore "$dir/key.p12" -storepass:env STORE_PASS >/dev/null
    ;;
  release)
    test -n "${ANDROID_SIGNING:-}" || { echo 'Missing ANDROID_SIGNING. Release signing skipped.' >&2; exit 1; }
    export STORE_PASS=${ANDROID_SIGNING%%:*}
    printf '%s' "${ANDROID_SIGNING#*:}" | base64 --decode > "$dir/key.p12"
    unset ANDROID_SIGNING
    ;;
  *) exit 2;;
esac
input=${2:?unsigned APK}
output=${3:?signed APK}
case "$1" in
  preview) id=dev.aicc.server.preview;;
  release) id=dev.aicc.server;;
esac
aapt dump badging "$input" > "$dir/manifest"
grep -Fq "package: name='$id' " "$dir/manifest"
if [[ $1 == release ]] && grep -q application-debuggable "$dir/manifest"; then exit 1; fi
apksigner sign --ks "$dir/key.p12" --ks-key-alias aicc --ks-pass env:STORE_PASS \
  --v4-signing-enabled false --out "$dir/signed.apk" "$input"
unset STORE_PASS
zipalign -P 16 -c 4 "$dir/signed.apk"
apksigner verify --verbose --print-certs "$dir/signed.apk" | tee "$dir/verified"
if [[ $1 == release ]]; then
  actual=$(awk '/Signer #1 certificate SHA-256 digest:/ {print $NF}' "$dir/verified")
  [[ "$actual" == "$(cat android-server/cert.sha256)" ]] || { echo 'Unexpected signing certificate'; exit 1; }
fi
cp "$dir/signed.apk" "$output"
(cd "$(dirname "$output")" && sha256sum "$(basename "$output")") > "$output.sha256"
