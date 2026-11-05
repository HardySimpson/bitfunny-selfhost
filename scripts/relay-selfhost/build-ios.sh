#!/usr/bin/env bash
# Build an unsigned iOS IPA for this fork on a macOS machine.
#
# Xcode links a prebuilt Kotlin framework, so the shared core has to be produced
# first; none of that can happen on Linux. The CI job does the same steps, this
# script exists for when the runner minutes are unavailable.
#
# Usage:
#   scripts/relay-selfhost/build-ios.sh --version 1.0.8 --relay-host www.example.net
#
# The source tree is restored before exit, so the checkout stays clean.
set -euo pipefail

version=""
relay_host=""
out_dir="dist"
keep_tree="no"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) version="${2:-}"; shift 2 ;;
    --relay-host) relay_host="${2:-}"; shift 2 ;;
    --out) out_dir="${2:-}"; shift 2 ;;
    --keep) keep_tree="yes"; shift ;;
    -h|--help) sed -n '2,/^set -euo/{/^set -euo/d;p}' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$version" ] || [ -z "$relay_host" ]; then
  echo "both --version and --relay-host are required" >&2
  exit 2
fi

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

for tool in node xcodebuild; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "$tool is required and was not found" >&2
    exit 1
  }
done

if [ -z "${JAVA_HOME:-}" ]; then
  echo "JAVA_HOME must point at a JDK 17 or newer" >&2
  exit 1
fi

# The branding and relay patches rewrite tracked sources. Refusing to start on a
# dirty tree keeps the automatic restore from throwing away someone's work.
if ! git diff --quiet -- src; then
  echo "src/ has uncommitted changes; commit or discard them first" >&2
  exit 1
fi

restore() {
  if [ "$keep_tree" = "yes" ]; then
    echo "keeping the patched sources in src/ (--keep)"
    return
  fi
  git checkout -- src
  echo "restored src/ to the committed state"
}
trap restore EXIT

echo "== apply the fork identity =="
node scripts/relay-selfhost/apply-relay-origin.mjs --host "$relay_host"
node scripts/relay-selfhost/apply-brand.mjs
node scripts/relay-selfhost/apply-relay-origin.mjs --check
node scripts/relay-selfhost/stamp-mobile-version.mjs --platform ios --version "$version"

echo "== build the shared Kotlin framework =="
(
  cd src/apps/mobile/shared
  ./gradlew :core-feature:assembleOpenBitFunMobileCoreXCFramework --no-daemon --console=plain
)

framework="src/apps/mobile/shared/core-feature/build/XCFrameworks/debug/OpenBitFunMobileCore.xcframework"
if [ ! -d "$framework" ]; then
  echo "the Kotlin framework is not at $framework; Xcode would fail to link" >&2
  find src/apps/mobile/shared/core-feature/build -maxdepth 3 -name '*.xcframework' >&2 || true
  exit 1
fi

echo "== build the app without signing =="
(
  cd src/apps/mobile/ios
  xcodebuild -project OpenBitFun.xcodeproj -scheme OpenBitFun \
    -configuration Debug -sdk iphoneos -derivedDataPath build \
    CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
    build
)

app="$(find src/apps/mobile/ios/build -maxdepth 4 -name 'OpenBitFun.app' -type d | head -1)"
if [ -z "$app" ]; then
  echo "xcodebuild reported success but no .app was produced" >&2
  exit 1
fi

echo "== package the unsigned IPA =="
staging="$(mktemp -d)"
mkdir -p "$staging/Payload"
cp -R "$app" "$staging/Payload/"
mkdir -p "$out_dir"
ipa="$out_dir/bitfunny-${version}-ios-unsigned.ipa"
rm -f "$ipa"
( cd "$staging" && zip -qry "$OLDPWD/$ipa" Payload )
rm -rf "$staging"

echo "artifact: $ipa"
echo "sha256:   $(shasum -a 256 "$ipa" | awk '{print $1}')"
echo
echo "The IPA is unsigned: a re-signing tool (Sideloadly, AltStore) or Xcode is"
echo "still needed to install it, and that tool needs your own signing identity."
