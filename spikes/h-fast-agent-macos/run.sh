#!/bin/sh
# A-01 Phase 0: run sadbox-agent inside an Apple `container` VM and publish
# two unix sockets (the agent, and a second listener such as the proxy relay).
# Reproduce with any arm64 macOS 26+ machine and container 1.4.x.
set -eu
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
root=$(CDPATH= cd -- "$here/../.." && pwd)
image=${IMAGE:-sadbox-base:latest}
name=${NAME:-a01-spike}

mkdir -p "$here/bin" "$here/run"
echo "→ building the guest agent (linux/arm64)"
(cd "$root/guest/agent" && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
  go build -trimpath -ldflags "-s -w -X main.version=spike" \
  -o "$here/bin/sadbox-agent-linux-arm64" .)

container stop "$name" >/dev/null 2>&1 || true
container rm --force "$name" >/dev/null 2>&1 || true
rm -f "$here/run/"*.sock

echo "→ running $name with two published sockets"
container run --name "$name" --detach -u root \
  --publish-socket "$here/run/agent.sock:/run/sadbox/agent.sock" \
  --publish-socket "$here/run/carrier.sock:/run/sadbox/carrier.sock" \
  --volume "$here/bin:/spike" \
  "$image" /bin/sh -c \
    'mkdir -p /run/sadbox; \
     /spike/sadbox-agent-linux-arm64 -listen unix:/run/sadbox/agent.sock -init off & \
     /spike/sadbox-agent-linux-arm64 -listen unix:/run/sadbox/carrier.sock -init off & \
     sleep infinity'

echo "→ host sockets"; ls -l "$here/run"
echo "→ host client"; bun "$here/client.ts" agent
echo "→ latency"; bun "$here/perf.ts" "$name"
echo "→ PTY"; bun "$here/terminal.ts"
echo
echo "The containers are left running for the next experiment:"
echo "  container stop $name && container rm $name"
