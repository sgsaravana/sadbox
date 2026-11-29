# Spike H — the guest agent inside Apple `container` (A-01 Phase 0)

**Status: passed, go.** The Linux guest agent (`guest/agent`) runs as a daemon
inside a macOS `container` VM, listens on a guest unix socket, and is reachable
from the host over a socket published with `--publish-socket`. The host client
(`src/driver/agent.ts`) drives ping, exec, stdin, byte capture, streams and a
PTY through it. Two published sockets coexist on one VM.

Measured on 2026-11-29:

- macOS 27.2.1, Apple silicon (arm64)
- `container` CLI 1.4.1 (release)
- image `sadbox-base:latest` (Debian trixie, the current base image)
- agent built with Go 1.24.2 for linux/arm64, static

## Why this matters

Every guest operation in `src/driver/container.ts` shells out to
`container exec`: exec, PTY, port-forward streams, copy-in and the detail probes.
The CLI pays roughly 70–120 ms per call. The KVM and vz drivers already use the
Go agent over vsock/unix; this spike shows the same client works on the macOS
backend over a published unix socket.

## Numbers

30 iterations each, warm, on the test VM:

| Operation | Agent (published socket) | `container exec` |
|---|---|---|
| `exec true` | **p50 0.9 ms**, p95 2.8 ms | p50 72.8 ms, p95 121.6 ms |
| `sh -c 'id -un'` | **p50 1.1 ms**, p95 1.6 ms | p50 71.6 ms, p95 106.9 ms |

That is ~80× lower p50 and ~40× lower p95. PTY round trips behave the same
(`stty size` reports the requested 40×100; a resize during the session is
applied). A 1 MB capture, a stdin round trip and a streamed command all arrive
intact. The exact numbers will vary by host; the ratio is the point.

## What was tested

1. **Two published sockets.** `container run` accepts
   `--publish-socket` twice; both host socket files appear, and two agents (one
   per socket) answer ping. This leaves a socket for the proxy relay and one
   for the agent.
2. **Started from `container exec`.** A container running `sleep infinity`:
   ```sh
   container exec -u root a01-exec sh -c \
     'setsid /spike/sadbox-agent-linux-arm64 -listen unix:/run/sadbox/agent.sock -init off >/tmp/agent.log 2>&1 < /dev/null &'
   ```
   The daemon outlives the exec session and serves the host socket.
3. **Start after stop.** `container stop` removes the published host socket;
   `container start` recreates it. The agent does not survive the stop: it must
   be started again on start (as expected). After restarting it, the same host
   path works.
4. **Image config.** Without `/etc/sadbox/image.json`, the agent runs commands
   as root in `/root`. Writing
   ```json
   {"User":"agent","WorkingDir":"/home/agent/workdir","Env":["PATH=…","LANG=…","LC_ALL=…"]}
   ```
   makes `sh -c 'id -un; pwd'` return `agent`, `/home/agent/workdir` and the
   image's PATH. **Phase 1 must bake this file into the macOS image.**
5. **PTY.** Output, exit and `resize` work through `agentClient.terminal`.
6. **Streams.** `execCaptureBytes` (1 MB), `execWithStdin` and `stream` all
   work over the published socket.

## Reproduce

```sh
spikes/h-fast-agent-macos/run.sh        # builds the agent, starts the VM, runs the checks
spikes/h-fast-agent-macos/perf.ts       # p50/p95 against the CLI
spikes/h-fast-agent-macos/terminal.ts   # PTY output and resize
spikes/h-fast-agent-macos/ping.ts exec 1000
```

`bin/` and `run/` are ignored. The spike leaves `a01-spike` running:

```sh
container stop a01-spike && container rm a01-spike
```

The container start/stop experiment uses `a01-exec` and was run by hand; see
the log above. The agents are started with `setsid`, not `nohup`, and stdin
redirected from `/dev/null` so a closed exec session cannot signal them.

## Findings for the implementation

- `--publish-socket` is repeatable. Use two host paths (agent and proxy
  carrier) under the data dir's `run/` directory, mode 0600/0700.
- The agent must be started (and restarted after `start`) by the driver. A
  short `waitForAgent` on the host socket is the readiness check; fall back to
  the CLI if it does not answer.
- The macOS image has `USER agent`. Install the agent binary as root before
  that line and write `/etc/sadbox/image.json` there with the final User,
  WorkingDir and Env. Without it, execs run as root, which would change
  ownership of every file the probes, the editor and the agents touch.
- Keep the CLI path permanently for VMs created before the image update
  (their disk has no agent) and as `SADBOX_FAST_EXEC=0` rollback.
- A stale agent from a previous experiment can keep the guest socket; the
  driver's start path should be idempotent (check ping first, then start, and
  remove a stale guest socket before binding).

## Next

Phase 1 of the plan in `docs/PERFORMANCE-IMPROVEMENT-PLAN.md`: add the agent
and `/etc/sadbox/image.json` to `images/base/Dockerfile`, include the agent
sources in `baseImageFiles`, and let the recipe hash rebuild the image. Then
Phase 2 wires `src/driver/container.ts` to the agent with the CLI fallback.
