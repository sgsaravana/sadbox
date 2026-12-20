#!/usr/bin/env bash
# Set the sadbox version wherever it is written down: src/config.ts (what
# `sadbox version` prints), package.json, the installer pin examples in
# README.md and docs/INSTALL.md (SADBOX_VERSION=v…), and the version + date in
# the TODO and ROADMAP headers. A beta example
# ("SADBOX_VERSION=vX.Y.Z-beta.1") is a placeholder and is left alone.
#
#   ./scripts/set-version.sh 0.3.0 [2026-12-02]   (a leading "v" is fine: v0.3.0)
#
# The optional date is what docs/TODO.md and docs/ROADMAP.md record; it defaults
# to today (UTC).
#
# release.yml runs this with the pushed tag, so the released binary always
# reports the tag it was built from.
set -euo pipefail

VERSION="${1:?usage: set-version.sh <version>}"
VERSION="${VERSION#v}"
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  echo "not a version: $VERSION (expected e.g. 0.3.0 or 0.3.0-rc.1)" >&2
  exit 1
fi

cd "$(dirname "$0")/.."

V="$VERSION" perl -pi -e 's/^(export const VERSION = ")[^"]*(";)/$1$ENV{V}$2/' src/config.ts
# only the first "version" key — the package's own
V="$VERSION" perl -pi -e 'if (!$done && s/^(\s*"version":\s*")[^"]*(")/$1$ENV{V}$2/) { $done = 1 }' package.json

grep -q "^export const VERSION = \"$VERSION\";" src/config.ts || { echo "src/config.ts: VERSION line not found" >&2; exit 1; }
grep -q "\"version\": \"$VERSION\"" package.json || { echo "package.json: version field not found" >&2; exit 1; }

# A pre-release build only stamps the binary: its README changes would be
# discarded (release.yml bumps main for stable tags only), and its example
# must not replace the stable one.
if [[ "$VERSION" == *-* ]]; then
  echo "version set to $VERSION (pre-release: README examples left alone)"
  exit 0
fi

# The docs' headers: "What's left after **v0.7.8** (2026-12-01)." in TODO and
# "> **Status: v0.7.8 (2026-12-01).**" in ROADMAP. The date is the release date
# (today, UTC, unless a second argument says otherwise). Only the version and
# date in those two lines are rewritten — the prose under them is hand-written.
V="$VERSION"
V_DATE="${2:-$(date -u +%F)}"
export V V_DATE
# TODO: "What's left after **v0.7.8** (2026-12-01)."
perl -pi -e 's/(\*\*v)\d+\.\d+\.\d+(\*\* \()\d{4}-\d{2}-\d{2}(\))/$1$ENV{V}$2$ENV{V_DATE}$3/' docs/TODO.md
# ROADMAP: "> **Status: v0.7.8 (2026-12-01).** everything …"
perl -pi -e 's/(Status: v)\d+\.\d+\.\d+( \()\d{4}-\d{2}-\d{2}(\))/$1$ENV{V}$2$ENV{V_DATE}$3/' docs/ROADMAP.md
grep -q "What's left after \*\*v$VERSION\*\* ($V_DATE)" docs/TODO.md \
  || { echo "docs/TODO.md: the 'What's left after' line was not updated" >&2; exit 1; }
grep -q "> \*\*Status: v$VERSION ($V_DATE)" docs/ROADMAP.md \
  || { echo "docs/ROADMAP.md: the Status line was not updated" >&2; exit 1; }

# The installer examples, but only a stable one: a beta example like
# "SADBOX_VERSION=vX.Y.Z-beta.1" (or a concrete beta left in an older doc)
# must not be rewritten to the stable version this script was called with.
for f in README.md docs/INSTALL.md; do
  V="$VERSION" perl -pi -e 's/(SADBOX_VERSION=)v\d+\.\d+\.\d+(?![0-9A-Za-z.\-])/$1v$ENV{V}/g' "$f"
done

# Every stable example must now be this version. Placeholders ("vX.Y.Z") and
# pre-release examples ("v…-beta.1") are skipped: they are not this release's.
left=""
for f in README.md docs/INSTALL.md; do
  got="$(V="$VERSION" perl -ne 'while (/(SADBOX_VERSION=v\d+\.\d+\.\d+)(?![0-9A-Za-z.\-])/g) { print "$1\n" unless "$1" eq "SADBOX_VERSION=v$ENV{V}" }' "$f")"
  [ -z "$got" ] || left="$left$f: $got"$'\n'
done
if [ -n "$left" ]; then
  echo "SADBOX_VERSION example(s) not updated: $left" >&2
  exit 1
fi
echo "version set to $VERSION"
