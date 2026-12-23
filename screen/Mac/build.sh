#!/usr/bin/env bash
# PORTABLE build (see PORTABLE.md). Offline, copy-then-build:
#   build.sh <fresh-absolute-output-dir>
# Copies this source tree into <out>/work/src, builds Mbed TLS (vendored,
# CMake-free) and the Swift package there, packages <out>/TailRemote DSH.app
# and runs codesign --verify only. It never launches/installs the app, never
# requests permissions, and makes no network access (no package dependencies).
# TMPDIR and the clang module cache are placed under <out> so building on a
# nearly-full startup disk does not spill temp/cache files onto it.
set -euo pipefail
if [[ $# -ne 1 || "$1" != /* ]]; then
  echo "usage: $0 <fresh-absolute-output-dir>" >&2; exit 2
fi
OUT="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1")"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SOURCE_ZIP="${DSH_SCREEN_SOURCE:-$SCRIPT_DIR/../TailRemote-source.zip}"
[[ -s "$SOURCE_ZIP" && ! -L "$SOURCE_ZIP" ]] || { echo 'Place the matching TailRemote-source.zip alongside Mac/ and Windows/.' >&2; exit 2; }
case "$OUT" in "$SCRIPT_DIR"|"$SCRIPT_DIR"/*) echo "error: output dir must not be inside the source tree" >&2; exit 2;; esac
if [[ -e "$OUT" && -n "$(ls -A "$OUT" 2>/dev/null)" ]]; then
  echo "error: output dir must be fresh (missing or empty): $OUT" >&2; exit 2
fi
command -v swift >/dev/null && command -v clang >/dev/null && command -v python3 >/dev/null \
  || { echo "error: swift, clang and python3 are required" >&2; exit 1; }
START="$(python3 -c 'import time; print(time.time())')"
mkdir -p "$OUT/tmp" "$OUT/clang-module-cache"
# swiftc crashes with a non-ASCII TMPDIR (observed Swift 6.4: -print-target-info
# SIGTRAP). Point TMPDIR / the module cache at ASCII symlinks whose targets are
# the dirs under $OUT, so temp/cache files still land in $OUT.
LINKS="$(mktemp -d /private/tmp/dsh-tailremote.XXXXXXXX)"
TMP_LINK="$LINKS/temp"; MC_LINK="$LINKS/modules"
cleanup_links() {
  [[ "$LINKS" == /private/tmp/dsh-tailremote.???????? && ! -L "$LINKS" ]] || return
  if [[ -L "$TMP_LINK" && "$(readlink "$TMP_LINK")" == "$OUT/tmp" ]]; then unlink "$TMP_LINK"; fi
  if [[ -L "$MC_LINK" && "$(readlink "$MC_LINK")" == "$OUT/clang-module-cache" ]]; then unlink "$MC_LINK"; fi
  rmdir "$LINKS"
}
trap cleanup_links EXIT
ln -s "$OUT/tmp" "$TMP_LINK"; ln -s "$OUT/clang-module-cache" "$MC_LINK"
export TMPDIR="$TMP_LINK/"
export CLANG_MODULE_CACHE_PATH="$MC_LINK"
WORK="$OUT/work"; COPY="$WORK/src"; PREFIX="$WORK/mbedtls-min"; SCRATCH="$WORK/swift-build"
mkdir -p "$COPY"
rsync -a --exclude=.build --exclude=.DS_Store --exclude=__pycache__ "$SCRIPT_DIR/" "$COPY/"
# 1) Vendored Mbed TLS (hash-checked inside the script), installed under $WORK.
bash "$COPY/tailrtc/scripts/build_mbedtls_min.sh" "$PREFIX" "$WORK"
# 2) Swift release arm64 build in the copy. Prefix maps strip the local work
#    path from debug/file info (-debug-prefix-map Swift, -ffile-prefix-map C).
export TAILRTC_MBEDTLS_PREFIX="$PREFIX"
unset TAILREMOTE_WEBRTC_LOCAL_PATH || true
cd "$COPY/macos"
swift build -c release --arch arm64 --product TailRemote --scratch-path "$SCRATCH" \
  -Xswiftc -DTAILREMOTE_RELEASE_APP \
  -Xswiftc -debug-prefix-map -Xswiftc "$WORK=/build" \
  -Xcc -ffile-prefix-map="$WORK=/build" \
  -Xcc -fmodules-cache-path="$MC_LINK"
BIN_PATH="$(swift build -c release --arch arm64 --scratch-path "$SCRATCH" --show-bin-path)"
# 3) Package a plain foreground .app into $OUT (no service/daemon files).
APP="$OUT/TailRemote DSH.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/Web"
cp "$COPY/macos/Packaging/Info.plist" "$APP/Contents/Info.plist"
cp "$COPY/macos/Packaging/TailRemote.icns" "$APP/Contents/Resources/"
cp "$COPY/LICENSE" "$COPY/THIRD_PARTY_LICENSES.md" "$APP/Contents/Resources/"
rsync -a "$COPY/web/" "$APP/Contents/Resources/Web/"
cp "$SOURCE_ZIP" "$APP/Contents/Resources/Web/DSH-source.zip"
# Strip object-file records (including absolute build paths) before signing.
/usr/bin/strip -S -x -o "$APP/Contents/MacOS/TailRemote" "$BIN_PATH/TailRemote"
codesign -fs - --timestamp=none "$APP"
codesign --verify --strict "$APP"
END="$(python3 -c 'import time; print(time.time())')"
python3 - "$START" "$END" "$APP" <<'PYEOF'
import sys
print(f"OK app={sys.argv[3]} elapsed={float(sys.argv[2])-float(sys.argv[1]):.1f}s")
PYEOF
lipo -info "$APP/Contents/MacOS/TailRemote" || true
