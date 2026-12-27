#!/usr/bin/env bash
# Install Bun for CI without relying on oven-sh/setup-bun's downloader.
#
# setup-bun uses @actions/tool-cache, which retries 5xx/408/429 but not a
# transient HTTP 403 from GitHub's release asset CDN. Fetch the release asset
# with curl's retry loop instead (BUN_VERSION=latest by default).
set -euo pipefail

version="${BUN_VERSION:-latest}"
if [ "$version" = "latest" ]; then
  tag="$(
    curl -fsSI --retry 8 --retry-delay 3 --retry-all-errors --connect-timeout 20 --max-time 60 \
      https://github.com/oven-sh/bun/releases/latest |
      tr -d '\r' |
      awk 'tolower($1) == "location:" { print $2 }' |
      sed 's#.*/tag/##' |
      head -1
  )"
  if [ -z "$tag" ]; then
    echo "::error::could not resolve the latest Bun release" >&2
    exit 1
  fi
  version="${tag#bun-v}"
fi
version="${version#bun-}"
version="${version#v}"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) asset="bun-linux-x64.zip" ;;
  Linux-aarch64 | Linux-arm64) asset="bun-linux-aarch64.zip" ;;
  Darwin-arm64) asset="bun-darwin-aarch64.zip" ;;
  Darwin-x86_64) asset="bun-darwin-x64.zip" ;;
  *)
    echo "::error::unsupported platform for Bun: $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

url="https://github.com/oven-sh/bun/releases/download/bun-v${version}/${asset}"
tmpbase="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
mkdir -p "$tmpbase"
work="$(mktemp -d "$tmpbase/bun-setup.XXXXXX")"
trap 'rm -rf "$work"' EXIT

echo "Installing Bun v${version} from ${url}"
curl -fsSL --retry 8 --retry-delay 3 --retry-all-errors --connect-timeout 20 --max-time 300 \
  --output "$work/$asset" "$url"
unzip -q "$work/$asset" -d "$work/unpacked"

bin="$(find "$work/unpacked" -type f -name bun -print -quit)"
if [ -z "$bin" ]; then
  echo "::error::the Bun archive did not contain a bun executable" >&2
  exit 1
fi
 mkdir -p "$HOME/.bun/bin"
 tmpbin="$HOME/.bun/bin/.bun.new.$$"
 cp "$bin" "$tmpbin"
 chmod 0755 "$tmpbin"
 # Replace the directory entry, not the running binary in place: overwriting a
 # Bun binary that another process (a local dev server, say) is executing can
 # make later execs of that path die with SIGKILL on macOS.
 mv -f "$tmpbin" "$HOME/.bun/bin/bun"
if [ -n "${GITHUB_PATH:-}" ]; then
  echo "$HOME/.bun/bin" >> "$GITHUB_PATH"
fi
"$HOME/.bun/bin/bun" --version
