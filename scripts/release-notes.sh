#!/usr/bin/env bash
# Print the release notes for a tag: every non-merge commit since the previous
# release, grouped by its conventional-commit prefix.
#
#   ./scripts/release-notes.sh v0.8.3            # previous tag found with git describe
#   ./scripts/release-notes.sh v0.8.3 v0.8.2     # or named explicitly
#
# release.yml uses this for a tag-push release (the body it creates) and for a
# release published in the UI. GitHub's "Generate release notes" button only
# lists merged pull requests by title, so a branch with several commits shows
# as one line there; this script lists each commit.
set -euo pipefail

TAG="${1:?usage: release-notes.sh <tag> [previous-tag]}"
PREV="${2:-}"

cd "$(dirname "$0")/.."

if [ -z "$PREV" ]; then
  PREV="$(git describe --tags --abbrev=0 --match 'v*' "${TAG}^" 2>/dev/null || true)"
fi
RANGE="${PREV:+$PREV..}$TAG"

{
  echo "## Changes"
  echo

  log="$(git log --no-merges --invert-grep --grep='\[skip ci\]' --format='- %s (%h)' "$RANGE")"
  if [ -z "$log" ]; then
    echo "_No changes since the last release._"
  else
    printf '%s\n' "$log" | awk '
      {
        if ($0 ~ /^- (feat|add|new)(\(|:)/)             a = a $0 "\n"
        else if ($0 ~ /^- (fix|bug)(\(|:)/)              f = f $0 "\n"
        else if ($0 ~ /^- (perf|refactor)(\(|:)/)        p = p $0 "\n"
        else if ($0 ~ /^- docs(\(|:)/)                   d = d $0 "\n"
        else if ($0 ~ /^- (chore|test|ci|build|style)(\(|:)/) c = c $0 "\n"
        else o = o $0 "\n"
      }
      END {
        if (a != "") printf "### Added\n\n%s\n", a
        if (f != "") printf "### Fixed\n\n%s\n", f
        if (p != "") printf "### Performance and refactors\n\n%s\n", p
        if (o != "") printf "### Other changes\n\n%s\n", o
        if (c != "") printf "### Maintenance\n\n%s\n", c
        if (d != "") printf "### Documentation\n\n%s\n", d
      }'
  fi

  if [ -n "$PREV" ] && [ -n "${GITHUB_REPOSITORY:-}" ]; then
    echo
    echo "**Full changelog:** https://github.com/${GITHUB_REPOSITORY}/compare/${PREV}...${TAG}"
  fi
}
