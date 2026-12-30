# sadbox

Supervisor for **microVM AI-agent sandboxes** on Macs (Apple silicon and Intel),
on Linux hosts with KVM, and on Windows 11 x64 through WSL 2. Spin up isolated
Linux microVMs — each one a **project** — with a copy of a source folder and
Claude Code + toolchain baked in; watch and steer the agent through a browser
terminal attached to tmux inside the VM; give it vault variables and secrets it
can use but never read; keep agents' logins and history across VMs; copy the
agent's work back into your folder as uncommitted changes to review, without the
agent ever touching your original folder.

Projects are real VMs (own kernel, own memory) — not shared-kernel containers:
Apple's Virtualization.framework through the open-source
[`container`](https://github.com/apple/container) CLI on an Apple silicon Mac,
through [`vfkit`](https://github.com/crc-org/vfkit) on an Intel Mac, and
[Cloud Hypervisor](https://www.cloudhypervisor.org) on KVM on Linux.

![sadbox overview: browser workspace, supervisor with egress proxy/vault/routes/checkpoints, and isolated project microVMs](images/linkedin-sadbox-overview.png)

> **Use at your own risk.** sadbox is MITNC-1.0-licensed and is only a tool that runs
> VMs. You are solely responsible for the AI agents you run in it and for using
> it securely. Read the [disclaimer and liability](#disclaimer-and-liability)
> before you rely on it.

## Index

- [Status](#status) · [Releases](#releases) · [Supported platforms](#supported-platforms) · [Requirements](#requirements)
- [Quick start](#quick-start) · [What it does](#what-it-does) · [How it works](#how-it-works)
- [API](#api) · [Deploying](#deploying) · [Known limitations](#known-limitations-v0) · [Disclaimer and liability](#disclaimer-and-liability)
- [More documentation](#more-documentation)

## Status

v0 — the full vertical slice works: create → browser tmux terminal → vault →
agent logins & history → git sync-back → destroy, plus a browser editor that
can stage, commit, push, switch branches, stash and discard inside the VM. The
web UI has a **Home** overview, a project list, **Vaults**, **Agents**, and
**Settings** (default VM resources, project list order, and base-image tool versions), plus a
per-project detail view with live CPU/memory/disk/network usage, tmux state and
network activity.

Every VM's egress is routed through the supervisor as a **filtering MITM
proxy** — block-by-default with interactive, time-boxed approvals, allow/block
and header-rewrite rules (global or per-project), outbound WebSocket support,
and a live request log. **Vaults** hold variables and secrets a VM can use but
not read: proxy items are placeholders swapped on the wire, fetch items are
read on demand, and real secrets ask first. sadbox keeps agent logins and each
project's agent history, keyed so one project's store is never handed to
another.

See [docs/USAGE.md](docs/USAGE.md) for how each part works, [docs/research/](docs/research/)
for the design research and [`spikes/`](spikes/) for the de-risk experiments,
and [`docs/ROADMAP.md`](docs/ROADMAP.md) for what is next. Supported on Apple
silicon and Intel Macs, Linux with KVM, and **Windows 11 x64 through WSL 2**
(beta; see [Supported platforms](#supported-platforms)).

## Releases

<!-- LATEST_RELEASE:START -->
**Latest release: [v0.9.10](https://github.com/sgsaravana/sadbox/releases/tag/v0.9.10)** · published 2026-12-27 · [release notes →](https://github.com/sgsaravana/sadbox/releases/tag/v0.9.10)
<!-- LATEST_RELEASE:END -->

Every release ships prebuilt binaries for macOS/Linux (arm64/x64), the Windows
launcher (`sadbox-windows-x64.exe`), `LICENSE`, `THIRD_PARTY_NOTICES.md` and
`SHA256SUMS`. See [Building, releasing and maintaining](docs/MAINTAINING.md)
for cutting a release, pre-releases and the Homebrew tap, or browse the
[releases page](https://github.com/sgsaravana/sadbox/releases).

## Supported platforms

Every project is a real microVM: Apple's [`container`](https://github.com/apple/container)
on Apple silicon, [`vfkit`](https://github.com/crc-org/vfkit)
(Virtualization.framework) on Intel, and [Cloud Hypervisor](https://www.cloudhypervisor.org)
on KVM on Linux. The rest (proxy, vaults, agents, UI) is the same everywhere.

| Platform | Project VMs | Notes |
|---|---|---|
| **Mac, Apple silicon (M1 or later), macOS 26+** | ✅ **Supported** | Through Apple's `container` CLI. |
| **Linux x86_64 with KVM** (bare metal, home server, or cloud VM with nested virtualization) | ✅ **Supported, new** | Cloud Hypervisor microVMs; tested on Ubuntu 24.04 in CI. Runs natively or [in docker compose](docs/INSTALL.md#linux-with-docker-compose). |
| Linux arm64 with KVM (e.g. Graviton `.metal`) | ⚠️ Untested | Built for it, but not yet run on an arm64 KVM host. |
| Linux without `/dev/kvm` | ❌ | No hardware virtualization: see [EC2 and other clouds](#ec2-and-other-clouds). |
| **Mac, Intel (2018+, macOS 15+)** | ✅ **Supported, new in 0.5.0** | Virtualization.framework through `vfkit`; Docker is still needed for `sadbox setup`. `vz.it.test.ts` boots a real VM in CI on GitHub's Intel macOS runners. |
| Mac, Apple silicon, macOS 15 | ⚠️ Opt-in | Apple's `container` CLI needs macOS 26; `SADBOX_DRIVER=vz` uses the vfkit driver (arm64 guest) with Docker. |
| Mac, macOS 14 or earlier | ❌ | Below vfkit's supported floor (15) and Apple `container`'s (26). |
| Docker on a Mac | ❌ | A container there cannot reach the Mac's hypervisor; run sadbox natively. See [Deploying](#deploying). |
| **Windows 11 x64, WSL 2** | ✅ **Beta** | The Linux/KVM backend runs in WSL 2. Needs nested virtualization (`nestedVirtualization=true`), Docker Engine in WSL, and **Windows 11 x64** — Windows 10 and ARM64 have no nested KVM. See [`docs/windows-wsl2.md`](docs/windows-wsl2.md). |
| Windows 10, Windows on ARM64 | ❌ | No nested KVM in WSL 2. A native WHP backend is researched but not built ([`docs/research/16-windows.md`](docs/research/16-windows.md)). |
| Docker on Windows | ❌ | A container cannot reach the host hypervisor; run the Linux build inside WSL 2 natively. |

### EC2 and other clouds

A cloud VM needs KVM inside it (`ls /dev/kvm`):

- **AWS:** nested virtualization on Intel C8i / M8i / R8i families, or any `.metal` instance (the only way on Graviton).
- **GCP / Azure:** instance types with nested virtualization enabled.
- **GitHub Actions:** x86_64 Ubuntu runners have `/dev/kvm` (sadbox's own CI uses them); arm64 runners do not.

## Requirements

**Mac:** Apple silicon macOS 26+ uses Apple's [`container`](https://github.com/apple/container)
CLI; Intel (2018+, macOS 15+) uses [`vfkit`](https://github.com/crc-org/vfkit)
plus Docker (Desktop or colima with buildx) **running**. Apple silicon on
macOS 15 uses the vfkit path with `SADBOX_DRIVER=vz`. `git` and `openssl` must be
on `PATH`; Bun ≥ 1.3.5 is only needed when running from source.

**Linux:** `/dev/kvm` usable by your user, Docker + buildx usable by your user,
`git`, `openssl`, `curl`; optional `virtiofsd` 1.11+ (or uid 1000) so agent
history stays on the host. Cloud Hypervisor and its kernel are fetched by
`sadbox setup` into `~/.sadbox/kvm`.

**Windows 11 x64 (WSL 2, beta):** run inside WSL, not PowerShell. Needs Windows
11 x64, WSL 2 with `nestedVirtualization=true` in `%UserProfile%\.wslconfig`
(then `wsl --shutdown`), `/dev/kvm` in the distro, Docker Engine + buildx,
`git`, `openssl`, `curl`, and ~10 GB free; admin rights once. Full guide:
[`docs/windows-wsl2.md`](docs/windows-wsl2.md).

Detailed per-platform instructions: [docs/INSTALL.md](docs/INSTALL.md#requirements).

## Quick start

```sh
# macOS (Apple silicon):
brew install sgsaravana/tap/sadbox
# Intel Mac: brew install vfkit && start Docker Desktop or colima first
# Linux / WSL 2: curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh | sh

sadbox setup     # check dependencies, start the VM backend, build the base image (once, a few minutes)
sadbox serve     # http://localhost:7070
```

If the Homebrew tap is unavailable, use the install script on any platform (see
[docs/INSTALL.md](docs/INSTALL.md) for every option). The first `sadbox serve`
generates a sign-in password, prints it once and saves it to
`~/.sadbox/initial-password`. Set your own with `sadbox passwd`.

1. **Create a project** under **Projects**: give it a name and either a local
   folder (a git repo's history comes along; a plain folder is copied in and
   committed in the VM), a git URL to clone, or leave it empty. Tick any vault
   items it should use. While it is created, the form streams real command
   output under **Logs** (credentials redacted).
2. **Open Terminal ↗** and run `claude` (or `omp`, `opencode`). The first time,
   `/login` in Claude; sadbox keeps that login for future VMs. Egress is blocked
   by default — the first request to a new host waits for your approval in the
   terminal/editor tab or the project **Network** panel.
3. **Sync ▾ → Pull to local** copies the VM's workdir into your folder as
   ordinary uncommitted changes for you to review and commit. Nothing is
   committed for you, and uncommitted work of yours in the folder is never
   overwritten: the sync stops and lists what is in the way.

`sadbox doctor` reports what is missing. To update, run `sadbox update`; to
uninstall, remove the binary and `~/.sadbox`.

- Other install methods (install script, downloaded binary, from source,
  beta/pre-releases, docker compose): [docs/INSTALL.md](docs/INSTALL.md).
- Updating, keeping agents current and signing in: [docs/INSTALL.md](docs/INSTALL.md#updating)
  and [docs/CONFIG.md](docs/CONFIG.md#sign-in-password).
- CLI, environment variables and tuning: [docs/CONFIG.md](docs/CONFIG.md).

## What it does

- **Source, folder and sync** — create from a local folder (git history or
  plain folder with `.sadboxignore` support), a git remote to clone, or an
  empty VM; push local changes into the VM and pull the VM's changes back;
  `.env` files never enter a VM. [Details](docs/USAGE.md#source-folder-and-sync)
- **Terminal and editor** — xterm.js over a PTY into tmux inside the VM,
  terminal workspace restore on start, Agent Sessions resume, wrapped-URL
  recovery, file uploads into the VM, phone keys; browser editor with git
  colours, changed-line marks, staging, commit/push, branches, stash and
  discard. [Details](docs/USAGE.md#terminal-and-editor)
- **Approvals where you work** — held network requests appear in terminal and
  editor tabs; allow for one request/window/forever or block, with the same
  prompts on the project page. [Details](docs/USAGE.md#approvals-while-you-work)
- **Agents baked in** — Claude Code, omp and opencode (plus Bun, git, vim,
  ripgrep, jq) in the base image, with per-VM version probing and updates.
  [Details](docs/USAGE.md#agents-baked-in)
- **Optional apps** — install Blender or Docker in a VM from the project form
  or detail view; managed from the **Tools & apps** card.
  [Details](docs/USAGE.md#optional-apps)
- **Vaults** — typed variables and secrets encrypted at rest; proxy mode swaps
  placeholders for real values on bound hosts, fetch mode serves values on
  demand, secrets ask first; placeholders also appear in a managed workdir
  `.env` block and shell env updates reload at the next prompt. The master key
  (KEK) lives in the macOS Keychain by default, or in a Compose/Kubernetes
  secret on Linux; `sadbox key status|migrate|export` inspects or moves it.
  [Details](docs/USAGE.md#vaults)
- **Agent logins, settings and history** — Claude login owned and refreshed by
  sadbox, provider API keys captured into vault proxy items, user preferences
  (model, theme, colours) shared across VMs, history mounted per project id
  and preserved across rebuild/destroy. [Details](docs/USAGE.md#agent-logins-and-history)
- **Network proxy and isolation** — isolated VMs have no network interface;
  HTTP(S) goes through a block-by-default MITM proxy with global/per-project
  rules, header rewrites, internet cutoff, stored request log and approvals.
  [Details](docs/USAGE.md#network-proxy-and-isolation)
- **Port forwards, named routes and project links** — reach a VM port from the
  host, expose an HTTP app at `<name>.<SADBOX_ROUTE_DOMAIN>`, or let one VM
  call another on one port. [Details](docs/USAGE.md#port-forwards-named-routes-and-project-links)
- **Project detail view** — live CPU/memory/disk/network graphs, tmux/terminal
  state, git/folder/remote info, tools/apps, a labeled and pinnable **checkpoint
  timeline** for workdir rollback, rebuild/restore and connection health.
  [Details](docs/USAGE.md#project-detail-view)

For the complete feature behavior, including git in the editor, git
setup/sync-back, optional apps and every detail view control, see
[docs/USAGE.md](docs/USAGE.md).

## How it works

```
Browser (dashboard + xterm.js tabs)
   │ REST + WebSocket
Supervisor (Bun/TS, this repo) ── SQLite state, AES-GCM vault + agent logins
   │ ProjectDriver interface
   ├─ macOS (Apple silicon): Apple container CLI ── one microVM per project
   ├─ macOS (Intel): vfkit + Virtualization.framework ── one microVM per project
   │         │ vsock (container exec / sadbox-agent)
   └─ Linux: Cloud Hypervisor on KVM ── one microVM per project
             │ vsock (sadbox-agent, the guest's init: guest/agent)
Guest: Debian + tmux + Bun + node (nvm) + Claude Code + omp + opencode, agent user,
       workdir = your repo copy
```

Everything works the same on all backends. Where the detailed guide says
`container exec` (how the supervisor runs a command in a VM), Linux and Intel
Macs use the guest agent over vsock instead.

Core pieces:

- **Supervisor** — Bun/TS server with SQLite state, vault/agent-login storage,
  the egress proxy, forwards/routes, and the web UI/API.
- **ProjectDriver** — swappable VM backend: Apple `container`, vfkit, or Cloud
  Hypervisor on KVM; one microVM per project.
- **Guest agent** — `sadbox-agent` runs commands, streams, terminals and guest
  socket connections over vsock on Linux/vz, and as a background agent on
  Apple `container`; the CLI is the fallback for older images.
- **Network path** — isolated VMs use a private guest relay socket to the
  supervisor's proxy; forwards, named routes and links reuse a persistent guest
  relay.
- **Connection tracking** — the supervisor pings each running VM every 15 s;
  a dropped guest connection is marked reconnecting/disconnected and
  re-established (restarting the guest agent, or replacing a wedged VMM /
  restarting the VM after it stays unreachable; the disk and restored
  workspace are kept), and stale tmux/tool readings are hidden while it
  recovers.

Deep dives: [docs/USAGE.md](docs/USAGE.md) for features, [docs/CONFIG.md](docs/CONFIG.md#performance-and-tuning)
for tuning and environment variables, [docs/API.md](docs/API.md) for the HTTP
and WebSocket API, and [docs/research/](docs/research/) for architecture
research.

## API

Every supervisor endpoint requires the session cookie (except
`/api/auth/login` and `/api/auth/status`). The full HTTP and WebSocket API
reference is in [docs/API.md](docs/API.md).

## Deploying

| Where | Project microVMs? |
|---|---|
| **Mac, native** (`sadbox serve`, under launchd for boot) | ✅ Apple `container` on Apple silicon; `vfkit` on Intel |
| **Linux with KVM, native** (`sadbox serve`, or `sadbox service install`) | ✅ Cloud Hypervisor; VMs keep running across supervisor restarts |
| **Linux with KVM, docker compose** | ✅ Cloud Hypervisor in the container; VMs stop with it |
| **Kubernetes (EKS) with KVM nodes** | ✅ Cloud Hypervisor in the pod; one replica, VMs stop with it |
| **Mac, in Docker/`container`** | ❌ web UI loads, but project create fails: no path to Virtualization.framework |

- Linux run at boot (systemd), macOS launchd setup, container image, EKS and
  Caddy/LAN details: [docs/DEPLOYING.md](docs/DEPLOYING.md).
- Container image and compose quickstart: [docs/INSTALL.md](docs/INSTALL.md#linux-with-docker-compose).
- EKS runbook and Helm chart: [`packaging/eks/`](packaging/eks/README.md).
- Caddy example config: [`packaging/caddy/Caddyfile.example`](packaging/caddy/Caddyfile.example).

## Known limitations (v0)

- **Plain HTTP UI and forward ports.** The UI is password-protected; put a TLS
  reverse proxy in front (see [Deploying](docs/DEPLOYING.md)) before exposing it.
  Sign-in forward cookies cross the network unencrypted; an open forward is raw
  TCP. Named routes avoid this for HTTP apps via Caddy TLS but need
  `SADBOX_ROUTE_DOMAIN` and are HTTP/WebSockets only.
- **Isolation limits.** On a Mac, projects created before `SADBOX_NETWORK`
  isolation stay on the NAT network until rebuilt. A program that ignores
  `HTTP(S)_PROXY` has no network at all. Outbound WebSockets are on by default
  from v0.8.0: turn them off in **Settings → Features** (`SADBOX_WS_EGRESS=0`
  forces off); each project still needs a grant, a `ws` rule and `wss://`, and
  frames are not inspected or redacted.
- **Vault limits.** Proxy items protect the value, not its use — prefer narrow
  bindings and least-privilege tokens. Response redaction covers string values
  of 8+ characters; encoded/split echoes are not caught. Fetched values are in
  the VM once read, so leave secrets asking.
- **Platforms.** Linux arm64 KVM is untested; Linux project disks copy ~2 GB
  unless `SADBOX_DATA` is on btrfs/xfs (`sadbox doctor` reports the mode);
  docker-compose VMs stop with the container. Agent history
  needs virtiofsd 1.11+ (or uid 1000) to stay on the host; otherwise it stays in
  the VM until copied out on rebuild. Windows is beta (WSL 2, x64 only) with no
  one-click installer.
- **Agents and auth.** Claude Code `/login` once in any VM (or use a
  `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` proxy item); omp/opencode OAuth
  logins are per VM. A known provider's API key becomes a vault proxy item; an
  unknown one is copied in readable. Agent history is keyed by project id.
- **VMs must be started by sadbox.** A VM started by hand with `container start`
  comes up without its proxy relay; sadbox restarts the relay within about half
  a minute.

Full details and edge cases: [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## More documentation

| Document | Contents |
|---|---|
| [docs/INSTALL.md](docs/INSTALL.md) | Requirements, every install method, Windows/WSL 2 beta, pre-releases, updating, first-run details |
| [docs/USAGE.md](docs/USAGE.md) | Source/sync, terminal/editor/git, approvals, agents, optional apps, vaults, project detail view, network proxy, routes/forwards/links |
| [docs/CONFIG.md](docs/CONFIG.md) | Sign-in password, CLI, performance tuning and environment variables |
| [docs/API.md](docs/API.md) | HTTP and WebSocket API reference |
| [docs/DEPLOYING.md](docs/DEPLOYING.md) | systemd, launchd, container image, Kubernetes/EKS, Caddy/LAN setup |
| [docs/MAINTAINING.md](docs/MAINTAINING.md) | Building binaries, release workflow, pre-releases and Homebrew tap |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | Detailed limitations and caveats |
| [docs/research/](docs/research/README.md) | Design research behind each subsystem |
| [docs/ROADMAP.md](docs/ROADMAP.md) · [docs/TODO.md](docs/TODO.md) | Roadmap and implementation notes |

## Disclaimer and liability

sadbox is a tool that runs virtual machines. It does not write, review, supervise
or take responsibility for the AI agents, models, prompts, code, commands or
content that you — or those agents — put into a VM.

**No warranty.** sadbox is provided "as is" and "as available", without warranty
of any kind, express or implied, including merchantability, fitness for a
particular purpose, title and non-infringement. Nothing guarantees that it is
error-free, secure, uninterrupted or fit for any particular use.

**You are responsible for what runs in it.** You are solely responsible for:

- the AI agents, models and providers you connect, and their outputs, actions,
  tool calls, cost and mistakes;
- everything run inside a VM — commands, code, packages, scripts, builds — and
  any effect it has inside or outside the VM;
- how you configure and operate sadbox: the sign-in password, `SADBOX_AUTH`,
  `SADBOX_HOST`, any reverse proxy, port forwards, named routes, network rules,
  approvals, vault items and their bindings, agent logins, and the host it runs
  on;
- the credentials, tokens, source code, data and personal information you give
  it, and keeping their scope and access least-privilege;
- backing up your folders, repositories, `~/.sadbox` state and anything else you
  care about.

**Using it securely is your responsibility.** A sandbox limits some risk; it does
not remove it. Treat a VM, its agent and anything it produces as untrusted. Do
not expose sadbox to a network without the precautions in
[Deploying](docs/DEPLOYING.md), and do not treat approval prompts, vault
placeholders or network isolation as a substitute for your own review.

**No liability.** To the maximum extent permitted by law, the authors and
contributors of sadbox are not liable for any direct, indirect, incidental,
special, consequential or punitive damages, or for any loss of data, profits,
revenue, business, goodwill or use, or for any security incident, breach, cost or
claim arising from or related to sadbox or its use — whether in contract, tort
(including negligence) or otherwise — even if advised of the possibility.

**Third parties.** sadbox is not affiliated with, and does not control, the AI
providers, agent tools, hypervisors or other software it downloads, runs or talks
to. Their terms, availability, pricing and behaviour are theirs, and your use of
them is between you and them.

**Licence.** sadbox is released under the [MITNC-1.0 licence](LICENSE) (MIT-style
terms with a No Claude exclusion), which already disclaims warranty and liability.
This notice is in addition to it, not a replacement for it. The components sadbox
downloads, builds or runs keep their own licences — see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

**Not legal advice.** This notice does not replace the licence terms of sadbox or
of third-party software, or your own legal and security review.
