#!/usr/bin/env bash
# Run from a clean checkout after npm ci. No Gradle daemon or Android Studio required.
set -euo pipefail
cd "$(dirname "$0")/.."
abi=${1:-arm64-v8a}
flavor=${2:-release}
case $abi in arm64-v8a|x86_64) ;; *) exit 2;; esac
case $flavor in release|preview) ;; *) exit 2;; esac
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME}}
android="$sdk/platforms/android-36/android.jar"
export PATH="$sdk/build-tools/35.0.0:$PATH"
base=android-server
out="$PWD/$base/out/$abi-$flavor"
rm -rf "$out"
mkdir -p "$out"/{gen,classes,dex,files/assets}
revision=$(git rev-parse HEAD)
digest=$(sha256sum self-hosted/transfer.mjs | cut -d' ' -f1)
cat >"$out/files/assets/migrate.txt" <<CMD
(set -eu; f=\$(mktemp --suffix=.mjs); trap 'rm -f "\$f"' EXIT; curl -fsSL https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$revision/self-hosted/transfer.mjs -o "\$f"; echo "$digest  \$f" | sha256sum -c -; aicc stop; node "\$f")
CMD
bash -n "$out/files/assets/migrate.txt"
python3 "$base/tools/native.py" "$abi" "$out/files" &
native=$!
python3 "$base/tools/site.py" "$out/files/assets/site.zip" &
site=$!
flags=()
if [[ $flavor == preview ]]; then flags+=(--rename-manifest-package dev.aicc.server.preview --debug-mode); fi
aapt2 compile --dir "$base/res" -o "$out/res.zip"
aapt2 link -o "$out/package.apk" -I "$android" --manifest "$base/AndroidManifest.xml" \
  --java "$out/gen" "${flags[@]}" "$out/res.zip"
javac -encoding UTF-8 -source 8 -target 8 -Xlint:-options -bootclasspath "$sdk/build-tools/35.0.0/core-lambda-stubs.jar:$android" \
  -d "$out/classes" "$out/gen/dev/aicc/server/R.java" "$base"/src/*.java
d8 --release --lib "$android" --min-api 28 --output "$out/dex" "$out"/classes/dev/aicc/server/*.class
wait "$site"
wait "$native"
(
  cd "$out"
  (cd dex && zip -q ../package.apk classes.dex)
  (cd files && zip -q0 ../package.apk assets/site.zip assets/migrate.txt && zip -q -D -r -5 ../package.apk lib assets/notices)
  zipalign -P 16 -f 4 package.apk unsigned.apk
  zipalign -P 16 -c 4 unsigned.apk
  aapt dump badging unsigned.apk | grep -E '^(package|sdkVersion|targetSdkVersion|native-code):'
)
