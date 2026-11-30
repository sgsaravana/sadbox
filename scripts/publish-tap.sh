#!/usr/bin/env bash
# Put the formula (packaging/homebrew/sadbox.rb) into a Homebrew tap checkout,
# commit it, and push. The download URLs and shas are already set by
# scripts/set-formula.sh when this runs in release.yml; the version is read from
# the URL (there is no version line in the formula).
#
#   ./scripts/publish-tap.sh <tap checkout>
#
# In CI: release.yml clones sgsaravana/homebrew-tap with the TAP_TOKEN secret
# into a temp dir and runs this. By hand:
#
#   git clone git@github.com:sgsaravana/homebrew-tap.git
#   ./scripts/publish-tap.sh homebrew-tap
#
# A tap that already has this version is left alone (exit 0), so a retried
# release does not make an empty commit.
set -euo pipefail

tap="${1:?usage: publish-tap.sh <tap checkout>}"
[ -d "$tap/.git" ] || { echo "$tap: not a git checkout" >&2; exit 1; }

cd "$(dirname "$0")/.."
src=packaging/homebrew/sadbox.rb
# Homebrew reads the version from the release URL; fall back to an explicit
# `version "…"` line for a formula from before that change.
version="$(sed -n 's#.*/releases/download/v\([^/"]*\)/sadbox-darwin-.*#\1#p' "$src" | head -n1)"
[ -n "$version" ] || version="$(sed -n 's/^  version "\([^"]*\)"$/\1/p' "$src")"
[ -n "$version" ] || { echo "$src: could not read the version (no release URL or version line)" >&2; exit 1; }

mkdir -p "$tap/Formula"
cp "$src" "$tap/Formula/sadbox.rb"
# A freshly created tap can be empty: start it on `main` so Homebrew, which
# reads the default branch, finds Formula/sadbox.rb.
git -C "$tap" rev-parse --verify HEAD >/dev/null 2>&1 || git -C "$tap" checkout -q -b main
git -C "$tap" add Formula/sadbox.rb
if git -C "$tap" diff --cached --quiet; then
  echo "tap already has sadbox $version"
  exit 0
fi

git -C "$tap" \
  -c user.name="${GIT_AUTHOR_NAME:-github-actions[bot]}" \
  -c user.email="${GIT_AUTHOR_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}" \
  commit -m "sadbox $version"
git -C "$tap" push -u origin HEAD
echo "tap: published sadbox $version"
