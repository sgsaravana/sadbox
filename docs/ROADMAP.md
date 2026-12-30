# sadbox — Roadmap

> **Status: v0.9.10 (2026-12-27).** Everything described here as shipped is on
> `main`. What is still open — verification runs, the rest of the performance
> pass and the feature backlog — is tracked with task-level detail in
> [`TODO.md`](TODO.md).
> Design background lives in [`research/`](research/README.md); the de-risk
> experiments are in [`spikes/`](../spikes/).

## What ships today

| Area | What works |
|---|---|
| Isolation | Every project is a real microVM: Apple `container` on Apple silicon, `vfkit`/Virtualization.framework on Intel Macs and as an opt-in on Apple silicon with macOS 15, Cloud Hypervisor on Linux/KVM. One `ProjectDriver` boundary, three drivers. |
| Supervisor | Bun + TypeScript single binary, SQLite, REST + WS API, PTY bridge, MITM egress proxy. macOS (launchd), Linux (systemd user unit) and docker compose. |
| Projects | Create from a local git folder, a plain folder (committed in the VM), an empty workdir, or a git URL; rebuild; stop/start; idle timeouts; per-VM CPU/memory/disk; defaults in Settings. A rebuild and a destroy copy the VM's workdir to this machine first, a stop copies it when something changed, and the **Checkpoint timeline** shows labeled, pinnable copies with one-click restore. A project can also be given a git remote or a local folder after it was created — including an empty one, once its workdir is made a repository. |
| Terminal | xterm.js ⇄ WS ⇄ PTY ⇄ guest `exec` ⇄ tmux, one browser tab per project, survives supervisor restarts; on a phone, swipes scroll (tmux copy mode) and a key row above the keyboard sends Esc, Tab, arrows, ^C and ^D. |
| Editor | Browser editor with file tree, stage/commit/push/branch switch/stash/discard, conflict guards against the agent's edits. |
| Sync | git-bundle sync-back to the source folder (uncommitted work included), connect a folder to a cloned project, push the folder into a running VM, env files never copied in. |
| Secrets / vaults | AES-256-GCM at rest; variables and secrets, per-item project access; **proxy** items exist only as placeholders in the VM and are swapped by the proxy (headers, optionally URL/body; responses redacted); **fetch** items are read on demand (`sadbox-vault`); every reveal/fetch is logged. |
| Agents | Claude Code login owned and refreshed by sadbox (VMs hold placeholders); omp/opencode API keys captured into the vault; user-level agent settings (model, theme, colours, editor preferences) shared across VMs; per-project agent history kept across rebuild/destroy, keyed by project id so it is never returned to another VM (even one of the same name). The project page lists the store's conversations and opens one in a terminal; a start after a stop recreates the tmux workspace (windows, panes and cwds) and resumes each agent's conversation in its own pane, and the picker selects that pane instead of opening a duplicate. The guest's env file carries `SADBOX_PROJECT`, so an agent in the workdir knows the project's name. |
| Network | VMs boot with no NIC; all egress goes through the proxy over a published unix socket. Block-by-default with time-boxed approvals; allow/block rules (global or per-project); header rewrites; persistent request log (7 days by default); one-click internet cutoff; rules derived from vault bindings. |
| Ports and links | Port forwards (sign-in or open), named host routes `<name>.<domain>`, one-way project links `<name>.sadbox.internal:<port>` — all carried by one guest relay per VM, not a process per connection. Forward links follow the scheme the operator chose for them (`SADBOX_FORWARD_SCHEME`), since a forward port is plain HTTP of its own. |
| UI / auth / ops | Home overview, live vitals and resource graphs (3m–12h), network panel (Activity/Rules/Header rules), vaults, agents, settings; password sign-in; `sadbox setup`/`doctor`/`service`; `sadbox update` with checksum verification. |
| Distribution | Release workflow (macOS/Linux arm64+x64, Windows launcher), `install.sh`, Homebrew tap (published by the release workflow once `TAP_TOKEN` is set), Caddy LAN guide, self-update. |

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
- **v0.7.0–v0.7.2:** the fast guest agent on Apple silicon (A-01: every exec,
  stream, PTY and stats call goes through the agent over a published socket
  instead of the `container` CLI; the CLI stays as the fallback), the MIT
  licence and third-party notices, release checksum and sidebar fixes.
- **v0.7.3:** the guest relay (A-02) — one process per VM carrying forwards,
  named routes and links, instead of one per connection — and push-based
  telemetry (A-04), which replaced the detail view's polling with one SSE
  stream per open project.
- **v0.7.4–v0.7.6:** the mobile terminal (swipes scroll through tmux copy mode,
  a key row above the on-screen keyboard, and a page that fits
  `visualViewport`) and attaching a git remote or a local folder to a project
  after create (including an empty one, whose workdir can be made a repository
  from its page).
- **v0.7.7:** forward links follow `SADBOX_FORWARD_SCHEME` instead of assuming
  http — `http` by default, since a forward port is plain HTTP of its own, with
  `auto`/`https` and a per-port Caddy recipe for TLS in front; a rebuild and a
  destroy copy the VM's workdir to this machine first
  (`~/.sadbox/backups/`, the newest `SADBOX_BACKUP_KEEP` kept) and refuse to go
  on when that copy fails; `sadbox update` stopped recommending a rebuild; and
  the guest learned its project's name.
- **v0.7.8:** **Restore…** puts a workdir backup back into the VM (and keeps the
  work it replaced), and a **stop** copies the workdir when anything in it is
  newer than the last copy — the cover for changes made outside an agent.
- **v0.8–v0.9:** periodic workdir copies (`SADBOX_BACKUP_EVERY_MIN`) and
  supervisor database backups (`SADBOX_DB_BACKUP_*`); the checkpoint timeline
  with labels, pinning and restore; shared user-level agent settings across
  VMs; workdir `.env` placeholders and live shell env refresh; last-used
  project sorting based on terminal/editor activity; the master key in the
  macOS Keychain or a Compose Secret, with `sadbox key status|migrate|export`;
  Prometheus metrics, EKS Helm/operations, reflink storage reporting; and a
  hardening pass across the proxy, vault, logins, network policy and paths.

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
- arm64 Linux on real KVM.
- One driver contract suite for `container`, `kvm` and `vz`.
- Agent-history round trip in `test/e2e-linux.ts`.
- The guest relay (A-02) on a real VM: a 100-asset page and an HMR socket
  through a forward spawn no guest processes after warm-up, and
  `SADBOX_PERSISTENT_RELAY=0` still works.

### Performance

The measured plan is in
[`PERFORMANCE-IMPROVEMENT-PLAN.md`](PERFORMANCE-IMPROVEMENT-PLAN.md) and
[`research/18-performance-deep-dive.md`](research/18-performance-deep-dive.md).
Phase 0 and Phase 1 shipped in v0.6.16 (guest-probe cache, proxy
rules/credentials/DNS caches, first-HTTPS-host stall, compressed static assets,
bounded database growth). Phase 2 shipped in v0.6.17–v0.6.18: the source archive
streams into the guest, push compares size/mtime before hashing,
`.sadboxignore` and plain-folder excludes apply, the editor polls less and
fetches only what it shows, provisioning batches its guest round trips, idle
loops are on demand, and the detail/activity/terminal UI does less work. The
Phase 1 leftovers followed: Ace is deferred on the editor page (the page paints
before the editor arrives), and the schema is applied once per database inside
one transaction, gated by `PRAGMA user_version`. A-04 replaced the detail
view's 1.5 s and 4 s polls with one SSE stream per open project (state changes
pushed as they happen, a 30 s fallback only when the stream is down), and the
cheap half of A-03 landed: image labels and disk metadata are cached, the image
recipes use BuildKit cache mounts, and `/api/perf` measures the disk clone. Of
Phase 3, A-01 shipped in v0.7.0 (the guest agent carries every macOS guest
operation) and A-02 shipped in v0.7.3 (one guest relay per VM for forwards,
routes and links; `SADBOX_PERSISTENT_RELAY=0` restores the per-connection `exec`
bridge for old images). The remaining A-03 work (CH snapshots on Linux) needs
a real KVM host to prove; btrfs/xfs reflink data dirs are documented and
reported by `sadbox doctor`. The conditional A-05 (proxy data plane on a
worker) stays closed until `/api/perf`'s `self.cpuPercentOfOneCore` shows
the loop is hot.

### Feature backlog

1. Verify the outbound WebSocket path on a real VM (enabled by default in
   Settings → Features; `SADBOX_WS_EGRESS=0/1` veto/force): grant, `ws` rule,
   echo, revoke.
2. Scale measurements: 10+ idle VMs, 1–2 GB repositories.
3. CH snapshot/restore (Linux) and a faster create than the 2 GB disk copy.
4. Homebrew tap one-time setup (tap repository + `TAP_TOKEN`); Windows
   one-click installer / distro image.
5. Named-route public shape (domain + wildcard DNS/cert + Caddy). Forward links
   already follow `SADBOX_FORWARD_SCHEME`; a forward port over TLS is one Caddy
   block per port (Caddyfile example, Option C).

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
  [named routes](research/17-named-routes.md) ·
  [performance deep dive](research/18-performance-deep-dive.md).
- Spikes: [A terminal](../spikes/a-terminal/README.md), [B image](../spikes/b-image/README.md),
  [C sync](../spikes/c-sync/README.md), [D credential proxy](../spikes/d-credential-proxy/README.md),
  [E Cloud Hypervisor](../spikes/e-cloud-hypervisor/README.md),
  [F agent sessions](../spikes/f-agent-sessions/README.md),
  [G named routes](../spikes/g-named-routes/README.md).
