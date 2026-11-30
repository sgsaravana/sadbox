#!/usr/bin/env bash
# Point the Homebrew formula (packaging/homebrew/sadbox.rb) at a release: both
# download URLs and the checksums of the two macOS binaries. The version itself
# is read from the URL, so there is no version line to rewrite.
#
#   ./scripts/set-formula.sh 0.3.0 <sha256 of sadbox-darwin-arm64> <sha256 of sadbox-darwin-x64>
#
# release.yml runs this after building, with the checksums of what it published.
set -euo pipefail

VERSION="${1:?usage: set-formula.sh <version> <arm64 sha256> <x64 sha256>}"
ARM_SHA="${2:?missing the arm64 sha256}"
X64_SHA="${3:?missing the x64 sha256}"
VERSION="${VERSION#v}"
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  echo "not a version: $VERSION" >&2
  exit 1
fi
for sha in "$ARM_SHA" "$X64_SHA"; do
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "not a sha256: $sha" >&2; exit 1; }
done

cd "$(dirname "$0")/.."
FORMULA=packaging/homebrew/sadbox.rb

# Each URL is followed by its own sha256 line; the arch in the file name says
# which checksum belongs there, so this does not depend on the block layout.
V="$VERSION" ARM="$ARM_SHA" X64="$X64_SHA" perl -pi -e '
  s{(/releases/download/)v[^/]+/}{$1v$ENV{V}/}g;
  $next = "ARM" if /sadbox-darwin-arm64"/;
  $next = "X64" if /sadbox-darwin-x64"/;
  if ($next && /^\s*sha256 "/) {
    s/^(\s*sha256 ")[^"]*(")/$1$ENV{$next}$2/;
    $next = "";
  }
' "$FORMULA"

[ "$(grep -c "/releases/download/v$VERSION/sadbox-darwin-" "$FORMULA")" = 2 ] || { echo "$FORMULA: expected two download URLs" >&2; exit 1; }
grep -q "sha256 \"$ARM_SHA\"" "$FORMULA" || { echo "$FORMULA: arm64 sha256 not set" >&2; exit 1; }
grep -q "sha256 \"$X64_SHA\"" "$FORMULA" || { echo "$FORMULA: x64 sha256 not set" >&2; exit 1; }
echo "formula set to $VERSION"
