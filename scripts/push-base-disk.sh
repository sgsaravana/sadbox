#!/usr/bin/env bash
# Publish a built base disk (`rootfs.ext4` + `meta.json`) as an OCI artifact,
# then pull it back and check that what a cluster will get is what was built.
#
#   ./scripts/push-base-disk.sh <ref> <disk-dir> [oras]
#   ./scripts/push-base-disk.sh ghcr.io/you/sadbox-base:v0.9.0-amd64 \
#     ~/.sadbox/kvm/images/sadbox-base_latest
#
# The ref's tag must say the architecture: a disk boots one arch's Cloud
# Hypervisor and holds one arch's guest binaries. Call `oras login` first.
set -euo pipefail

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  exit 64
}

[ $# -ge 2 ] || usage
ref=${1:?}
dir=${2:?}
oras=${3:-oras}

for f in rootfs.ext4 meta.json; do
  [ -s "$dir/$f" ] || { echo "$dir/$f is missing or empty — run 'sadbox setup' first" >&2; exit 1; }
done

recipe=$(jq -r '.recipe // empty' "$dir/meta.json" 2>/dev/null || true)
size=$(wc -c <"$dir/rootfs.ext4" | tr -d ' ')

# oras push refuses absolute file paths (1.2+), so push from the disk's own
# directory with relative names. Resolve the CLI first, because the subshell's
# working directory changes.
oras=$(command -v "$oras" || true)
[ -n "$oras" ] || { echo "oras is not installed (or not at '$oras')" >&2; exit 1; }

echo "→ oras push $ref (rootfs.ext4 ${size} bytes, recipe ${recipe:-?})"
(cd "$dir" && "$oras" push --artifact-type application/vnd.sadbox.disk.v1 \
  "$ref" rootfs.ext4 meta.json)

# A push is not proof: resolve and pull it the way the Kubernetes Job does.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
echo "→ pull back and compare"
"$oras" pull "$ref" -o "$tmp" >/dev/null

cmp -s "$dir/meta.json" "$tmp/meta.json" || {
  echo "meta.json did not round-trip through $ref" >&2
  exit 1
}
[ "$size" = "$(wc -c <"$tmp/rootfs.ext4" | tr -d ' ')" ] || {
  echo "rootfs.ext4 changed size through $ref" >&2
  exit 1
}

echo "✔ $ref"
echo "  recipe: ${recipe:-unknown}"
echo "  size:   ${size} bytes"
echo
echo "BASE_DISK_ARTIFACT=$ref"
