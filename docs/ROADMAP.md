# sadbox — Roadmap

> **Status: v0.6.15 (2026-11-29).** Everything described here as shipped is on
> `main`. What is still open — verification runs, the performance pass and the
> feature backlog — is tracked with task-level detail in [`TODO.md`](TODO.md).
> Design background lives in [`research/`](research/README.md); the de-risk
> experiments are in [`spikes/`](../spikes/).

## What ships today

| Area | What works |
|---|---|
| Isolation | Every project is a real microVM: Apple `container` on Apple silicon, `vfkit`/Virtualization.framework on Intel Macs and as an opt-in on Apple silicon with macOS 15, Cloud Hypervisor on Linux/KVM. One `ProjectDriver` boundary, three drivers. |
| Supervisor | Bun + TypeScript single binary, SQLite, REST + WS API, PTY bridge, MITM egress proxy. macOS (launchd), Linux (systemd user unit) and docker compose. |
| Projects | Create from a local git folder, a plain folder (committed in the VM), an empty workdir, or a git URL; rebuild; stop/start; idle timeouts; per-VM CPU/memory/disk; defaults in Settings. |
| Terminal | xterm.js ⇄ WS ⇄ PTY ⇄ guest `exec` ⇄ tmux, one browser tab per project, survives supervisor restarts. |
| Editor | Browser editor with file tree, stage/commit/push/branch switch/stash/discard, conflict guards against the agent's edits. |
| Sync | git-bundle sync-back to the source folder (uncommitted work included), connect a folder to a cloned project, push the folder into a running VM, env files never copied in. |
| Secrets / vaults | AES-256-GCM at rest; variables and secrets, per-item project access; **proxy** items exist only as placeholders in the VM and are swapped by the proxy (headers, optionally URL/body; responses redacted); **fetch** items are read on demand (`sadbox-vault`); every reveal/fetch is logged. |
| Agents | Claude Code login owned and refreshed by sadbox (VMs hold placeholders); omp/opencode API keys captured into the vault; per-project agent history kept across rebuild/destroy, returned to a new project of the same name. |
| Network | VMs boot with no NIC; all egress goes through the proxy over a published unix socket. Block-by-default with time-boxed approvals; allow/block rules (global or per-project); header rewrites; persistent request log (7 days by default); one-click internet cutoff; rules derived from vault bindings. |
| Ports and links | Port forwards (sign-in or open), named host routes `<name>.<domain>`, one-way project links `<name>.sadbox.internal:<port>`. |
| UI / auth / ops | Home overview, live vitals and resource graphs (3m–12h), network panel (Activity/Rules/Header rules), vaults, agents, settings; password sign-in; `sadbox setup`/`doctor`/`service`; `sadbox update` with checksum verification. |
| Distribution | Release workflow (macOS/Linux arm64+x64, Windows launcher), `install.sh`, Homebrew formula, Caddy LAN guide, self-update. |

### Platforms

| Platform | Project VMs | Notes |
|---|---|---|
| Mac, Apple silicon, macOS 26+ | ✅ Supported | Apple `container` CLI. |
| Mac, Intel (2018+, macOS 15+) | ✅ Supported | `vfkit`; Docker needed for image builds only. |
| Mac, Apple silicon, macOS 15 | ⚠️ Opt-in | `SADBOX_DRIVER=vz` (same vfkit driver, arm64 guest). |
| Linux x86_64 with KVM | ✅ Supported | Cloud Hypervisor; native or docker compose; tested on Ubuntu 24.04 CI with real VMs. |
| Linux arm64 with KVM | ⚠️ Untested | Builds; needs arm64 KVM hardware. |
| Windows 11 x64, WSL 2 | ✅ Beta | Linux/KVM backend in WSL; nested virtualization + Docker Engine in the distro. |
| Windows 10 / ARM64, any Docker-on-Mac/Windows | ❌ | No nested KVM / no hypervisor access. |

## How it got here

- **v0 (macOS):** the vertical slice — create, terminal, vault, sync-back,
  editor, destroy; the `ProjectDriver` split and the de-risk spikes (A
  terminal, B image/workdir, C sync).
- **v0.5.0:** Linux/KVM support (Cloud Hypervisor, Go guest agent, disk-image
  pipeline, compose packaging), Intel Macs (`vfkit`/`vz`), and the credential
  proxy, vaults, agent logins/history and network controls.
- **v0.5.1:** fixes and docs (the Blender optional app, deployment notes).
- **v0.6.0:** named routes (host mode), self-update, and the Windows 11/WSL 2
  beta.
- **v0.6.x:** Vite route hosts, forward sign-in passes, plain-folder commit
  timeouts, IPv6-loopback apps, proxy env on start, and stability fixes.

All of the older phase plans (L0–L7, the vault/credential phases, the Intel
work) are complete and were removed from this file. Their designs and the
measured results remain in [`research/`](research/README.md),
[`spikes/`](../spikes/), and the git history.

## Next

### Verification before calling the releases done

- Manual browser run on a real Linux/KVM host (native and compose).
- The Windows 11/WSL 2 acceptance checklist — v0.6.0 shipped before it was
  recorded as run.
- Spike D round 2: real short-lived tokens and a real Claude login/refresh
  through the credential proxy.
- `vz` driver CI on GitHub's Intel macOS runners; arm64 Linux on real KVM.
- One driver contract suite for `container`, `kvm` and `vz`.
- Agent-history round trip in `test/e2e-linux.ts`.

### Performance

The measured plan is on `research/performance-deep-dive`; Phase 0 and Phase 1
are implemented on `perf/phase-0-1`. It removes the steady-state guest
probe cost, caches the proxy's rules/credentials/DNS, fixes the first-HTTPS-host
stall, compresses static assets and bounds the database's growth. Phase 2
(editor, copy/push, provisioning, UI rendering, agent robustness) and Phase 3
(fast agent on Apple silicon, persistent guest relay, disk overlays/snapshots,
push telemetry) follow.

### Feature backlog

1. Outbound WebSockets through the proxy.
2. Non-git local folders (tar-in/tar-out with a diff preview and backed-up apply).
3. Vault KEK in Keychain (macOS) / compose secret (Linux), replacing keyfiles.
4. Live env-file and proxy-env rotation; a workdir `.env` writer.
5. Database backup (Litestream or periodic snapshots).
6. Scale measurements: 10+ idle VMs, 1–2 GB repositories.
7. CH snapshot/restore (Linux) and a faster create than the 2 GB disk copy.
8. Publish the Homebrew tap; Windows one-click installer / distro image.
9. Named-route public shape (domain + wildcard DNS/cert + Caddy) and TLS-correct
   forward links.
10. Readable generated release notes.

Path-based named routes are deliberately **not** planned: they break
root-absolute URLs and put the app on the UI's origin, where it could call
sadbox's API with the operator's session (see
[`research/17-named-routes.md`](research/17-named-routes.md) §8).

## Open questions

1. ~~`container exec -it` resize relay~~ — closed by Spike A.
2. Containerization's Linux port maturity: could it become the Linux driver too?
3. `container` CLI JSON output stability across majors — all CLI use is wrapped
   in `src/driver/container.ts`, but the version is not pinned.
4. Balloon/RAM behavior with 10+ idle VMs on a 32 GB host.
5. Workdir copy-in throughput for 1–2 GB repositories.

## Design and evidence

- [Research summary](research/README.md): decisions, architecture, open questions.
- [Requirements](research/00-requirements.md) · [backends](research/01-virtualization-backends.md) ·
  [deployment](research/02-deployment-portability.md) · [images](research/03-guest-image-provisioning.md) ·
  [terminal](research/04-tmux-web-terminal.md) · [secrets](research/05-secrets-management.md) ·
  [sync](research/06-workdir-sync.md) · [stack](research/07-supervisor-stack.md) ·
  [mac mini](research/09-mac-mini-deployment.md) · [proxy](research/10-network-proxy.md) ·
  [credential proxy](research/11-credential-proxy.md) · [vaults](research/12-vaults.md) ·
  [agent sessions](research/13-agent-sessions.md) · [Intel](research/14-intel-mac.md) ·
  [Docker Sandboxes](research/15-docker-sandboxes.md) · [Windows](research/16-windows.md) ·
  [named routes](research/17-named-routes.md) · 18: performance deep dive (on
  `research/performance-deep-dive`).
- Spikes: [A terminal](../spikes/a-terminal/README.md), [B image](../spikes/b-image/README.md),
  [C sync](../spikes/c-sync/README.md), [D credential proxy](../spikes/d-credential-proxy/README.md),
  [E Cloud Hypervisor](../spikes/e-cloud-hypervisor/README.md),
  [F agent sessions](../spikes/f-agent-sessions/README.md),
  [G named routes](../spikes/g-named-routes/README.md).
