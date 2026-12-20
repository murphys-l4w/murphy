#!/usr/bin/env bash
# Builds murphy.apk without Gradle, using the Android SDK build-tools directly.
set -euo pipefail
cd "$(dirname "$0")"

JAVA_HOME="${JAVA_HOME:-/opt/android-studio/jbr}"
export JAVA_HOME
export PATH="$JAVA_HOME/bin:$PATH"

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
BT="$SDK/build-tools/37.0.0"
AJAR="$SDK/platforms/android-37.0/android.jar"

OUT=build
rm -rf "$OUT"
mkdir -p "$OUT/res" "$OUT/classes" "$OUT/dex"

# 1. Resources + manifest -> base APK
"$BT/aapt2" compile --dir res -o "$OUT/res.zip"
"$BT/aapt2" link -o "$OUT/app-unsigned.apk" -I "$AJAR" --java "$OUT/gen" \
    --manifest AndroidManifest.xml --auto-add-overlay "$OUT/res.zip"

# 2. Java -> classes -> dex
find java "$OUT/gen" -name '*.java' > "$OUT/sources.txt"
javac --release 11 -d "$OUT/classes" -classpath "$AJAR" @"$OUT/sources.txt"
find "$OUT/classes" -name '*.class' > "$OUT/classes.txt"
"$BT/d8" --release --lib "$AJAR" --min-api 24 --output "$OUT/dex" @"$OUT/classes.txt"

# 3. Pack classes.dex into the APK, align, sign
python3 - "$OUT/app-unsigned.apk" "$OUT/dex/classes.dex" <<'PY'
import sys, zipfile
apk, dex = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk, 'a') as z:
    z.write(dex, 'classes.dex')
PY
"$BT/zipalign" -f 4 "$OUT/app-unsigned.apk" "$OUT/app-aligned.apk"

KS=keystore/murphy-release.jks
if [ ! -f "$KS" ]; then
    mkdir -p keystore
    keytool -genkeypair -keystore "$KS" -alias murphy -keyalg RSA -keysize 2048 \
        -validity 10000 -storepass murphyroom -keypass murphyroom \
        -dname "CN=Murphy, O=Murphy, C=US"
fi
"$BT/apksigner" sign --ks "$KS" --ks-key-alias murphy \
    --ks-pass pass:murphyroom --key-pass pass:murphyroom \
    --min-sdk-version 24 --out murphy.apk "$OUT/app-aligned.apk"
"$BT/apksigner" verify murphy.apk && echo "signature OK"

cp -f murphy.apk ../murphy.apk
echo "APK written to $(cd .. && pwd)/murphy.apk"
