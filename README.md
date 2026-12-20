# sadbox

Supervisor for **microVM AI-agent sandboxes** on Macs (Apple silicon and Intel),
on Linux hosts with KVM, and on Windows 11 x64 through WSL 2 (see
[Supported platforms](#supported-platforms)). Spin up
isolated Linux microVMs — each one a **project** — with a copy of a source
folder and Claude Code + toolchain baked in; watch and steer the agent through
a browser terminal attached to tmux inside the VM; give it vault variables and
secrets it can use but never read (proxy items — see [Vaults](#vaults)); keep
agents' logins and history across VMs;
copy the agent's work back into your folder on demand, as uncommitted changes
for you to review, without the agent ever touching your original folder.

Projects are real VMs (own kernel, own memory) — not shared-kernel containers:
Apple's Virtualization.framework through the open-source
[`container`](https://github.com/apple/container) CLI on an Apple silicon Mac,
through [`vfkit`](https://github.com/crc-org/vfkit) on an Intel Mac, and
[Cloud Hypervisor](https://www.cloudhypervisor.org) on KVM on Linux.

> **Use at your own risk.** sadbox is MITNC-1.0-licensed and is only a tool that runs
> VMs. You are solely responsible for the AI agents you run in it and for using
> it securely. Read the [disclaimer and liability](#disclaimer-and-liability)
> before you rely on it.

## Index

- [Status](#status)
- [Releases](#releases)
- [Supported platforms](#supported-platforms) — [EC2 and other clouds](#ec2-and-other-clouds)
- [Requirements](#requirements)
- [Install](#install)
  - [Windows 11 (WSL 2, beta)](#windows-11-wsl-2-beta)
  - [Option 1 — Homebrew (macOS)](#option-1--homebrew-macos)
  - [Option 2 — install script (prebuilt binary)](#option-2--install-script-prebuilt-binary)
  - [Option 3 — download the binary yourself](#option-3--download-the-binary-yourself)
  - [Option 4 — from source](#option-4--from-source)
  - [Installing a beta (pre-release)](#installing-a-beta-pre-release)
    - [Intel Mac (macOS 15+) — beta](#intel-mac-macos-15--beta)
    - [Apple silicon and Linux — beta](#apple-silicon-and-linux--beta)
    - [Windows 11 (WSL 2) — beta](#windows-11-wsl-2--beta)
    - [Or download the pre-release binary by hand](#or-download-the-pre-release-binary-by-hand)
    - [What a beta is, and is not](#what-a-beta-is-and-is-not)
  - [Linux, with docker compose](#linux-with-docker-compose)
  - [Updating](#updating)
- [First run](#first-run)
  - [Sign-in password](#sign-in-password)
  - [CLI](#cli)
- [Building & releasing](#building--releasing)
- [How it works](#how-it-works)
  - [Source, folder and sync](#source-folder-and-sync)
  - [Terminal and editor](#terminal-and-editor)
  - [Git in the editor](#git-in-the-editor)
  - [Approvals while you work](#approvals-while-you-work)
  - [Agents baked in](#agents-baked-in)
  - [Vaults](#vaults)
  - [Agent logins and history](#agent-logins-and-history)
  - [Git setup and sync-back](#git-setup-and-sync-back)
  - [Project detail view](#project-detail-view)
  - [Performance and tuning](#performance-and-tuning)
  - [Network proxy and isolation](#network-proxy-and-isolation)
  - [Port forwards, named routes and project links](#port-forwards-named-routes-and-project-links)
  - [Sign-in and sessions](#sign-in-and-sessions)
- [API](#api)
- [Deploying](#deploying)
  - [Linux: run at boot (systemd)](#linux-run-at-boot-systemd)
  - [macOS: run at boot (launchd)](#macos-run-at-boot-launchd)
  - [The container image](#the-container-image)
  - [Kubernetes (EKS)](#kubernetes-eks)
  - [Serving to the LAN behind Caddy (Mac mini home server)](#serving-to-the-lan-behind-caddy-mac-mini-home-server)
- [Known limitations (v0)](#known-limitations-v0)
- [Disclaimer and liability](#disclaimer-and-liability)

## Status

v0 — the full vertical slice works: create → browser tmux terminal →
vault → agent logins & history → git sync-back → destroy, with a browser editor that can stage,
commit, push, switch branches, stash and discard inside the VM. The web UI opens on a **Home** overview
(intro, feature tour, and quick-start) and has a side nav with a nested
project list, Vaults, Agents, and Settings (default VM CPU/memory/disk for new projects, base-image tool versions),
plus a per-project detail view with live CPU/memory/disk/network usage and
tmux state. Every VM's egress is routed through the supervisor as a **filtering
MITM proxy** — block-by-default with interactive, time-boxed approvals, allow/
block + header-rewrite rules (global or per-project), and a live request log on
the detail view. **Vaults** hold variables and secrets that a VM can use but
not read: a *proxy* item is only ever a placeholder in the VM, swapped for the
real value on the way out to the hosts it may reach; a *fetch* item is read on
demand (`sadbox-vault get`), and a secret asks you first. **Agents**: sadbox
keeps the agents' logins (Claude's it owns and refreshes, handing VMs
placeholders) and each project's agent history, keyed to that project so no
other VM — not even one with the same name — can be given it. See `docs/research/` for the design research and `spikes/` for
the de-risk experiments behind each piece, and [`docs/ROADMAP.md`](docs/ROADMAP.md)
for what's next. It runs on Apple silicon and Intel Macs, on Linux hosts with
KVM, and on **Windows 11 x64 through WSL 2** (beta; see
[Supported platforms](#supported-platforms)).

## Releases

<!-- LATEST_RELEASE:START -->
**Latest release: [v0.9.1](https://github.com/sgsaravana/sadbox/releases/tag/v0.9.1)** · published 2026-12-18 · [release notes →](https://github.com/sgsaravana/sadbox/releases/tag/v0.9.1)
<!-- LATEST_RELEASE:END -->

Every release ships prebuilt binaries for macOS/Linux (arm64/x64), the Windows
launcher (`sadbox-windows-x64.exe`), the licence and third-party notices
(`LICENSE`, `THIRD_PARTY_NOTICES.md`) and `SHA256SUMS`, built by
[`release.yml`](.github/workflows/release.yml). Cut one either way:

- **push a tag** — `git tag vX.Y.Z && git push origin vX.Y.Z`; or
- **publish a release in the GitHub UI** — the tag can be created there, and the
  build attaches the binaries to the release while keeping hand-written notes.
  If you use GitHub's **Generate release notes**, the workflow replaces those
  with the commit-based notes a tag push gets: GitHub's button lists merged PR
  titles, while the workflow lists every non-merge commit since the previous
  release, grouped by prefix.

Both paths run the same build. A tag with a dash (`vX.Y.Z-beta.1`) is published
as a **pre-release** either way: never `/releases/latest`, no version bump on
`main`, no Homebrew update. If an event is missed, the workflow's manual run
takes the tag as input.

[`release.yml`](.github/workflows/release.yml) and
[`update-readme-release.yml`](.github/workflows/update-readme-release.yml)
rewrite the line above either way — on a tag push, and when a release is
published from the UI. Pre-releases are ignored.
Browse them all on the [releases page](https://github.com/sgsaravana/sadbox/releases).

## Supported platforms

Every project is a real microVM. sadbox makes them with Apple's
[`container`](https://github.com/apple/container) tool on an Apple silicon Mac,
with [`vfkit`](https://github.com/crc-org/vfkit) (Virtualization.framework) on an
Intel Mac, and with [Cloud Hypervisor](https://www.cloudhypervisor.org) on KVM on
Linux. The rest (the proxy, vaults, agents, the UI) is the same everywhere.

| Platform | Project VMs | Notes |
|---|---|---|
| **Mac, Apple silicon (M1 or later), macOS 26+** | ✅ **Supported** | Through Apple's `container` CLI. |
| **Linux x86_64 with KVM** (bare metal, a home server, a cloud VM with nested virtualization) | ✅ **Supported, new** | Cloud Hypervisor microVMs. Tested on Ubuntu 24.04 in CI on real VMs. Runs natively or [in docker compose](#linux-with-docker-compose). |
| Linux arm64 with KVM (e.g. Graviton `.metal`) | ⚠️ Untested | Built for it, but not yet run on an arm64 KVM host. |
| Linux without `/dev/kvm` | ❌ | No hardware virtualization: see [EC2 and other clouds](#ec2-and-other-clouds). |
| **Mac, Intel (2018+, macOS 15+)** | ✅ **Supported, new in 0.5.0** | Virtualization.framework through `vfkit`, so `container` is not needed; Docker is. `vz.it.test.ts` boots a real VM in CI on GitHub's Intel macOS runners (the disk and kernel are built on a Linux runner, since those runners have no Docker). |
| Mac, Apple silicon, macOS 15 | ⚠️ Opt-in | Apple's `container` CLI needs macOS 26; `SADBOX_DRIVER=vz` uses the same vfkit driver as Intel (arm64 guest), with Docker. |
| Mac, macOS 14 or earlier | ❌ | Below vfkit's supported macOS floor (15) and Apple `container`'s (26). |
| Docker on a Mac | ❌ | A container there cannot reach the Mac's hypervisor; run sadbox natively. See [Deploying](#deploying). |
| **Windows 11 x64, WSL 2** | ✅ **Beta** | The Linux/KVM backend runs inside WSL 2. Needs nested virtualization (`nestedVirtualization=true`), Docker Engine in WSL, and **Windows 11 x64** — Windows 10 and ARM64 have no nested KVM. See [Windows (WSL 2)](#windows-11-wsl-2-beta). |
| Windows 10, Windows on ARM64 | ❌ | No nested KVM in WSL 2. A native WHP backend is researched but not built ([`docs/research/16-windows.md`](docs/research/16-windows.md)). |
| Docker on Windows | ❌ | A container cannot reach the host hypervisor; run the Linux build inside WSL 2 natively. |

### EC2 and other clouds

A cloud VM needs KVM inside it (`ls /dev/kvm`):

- **AWS:** nested virtualization on the Intel C8i / M8i / R8i families, or any
  `.metal` instance (the only way on Graviton).
- **GCP / Azure:** instance types with nested virtualization enabled.
- **GitHub Actions:** the x86_64 Ubuntu runners have `/dev/kvm` (sadbox's own CI
  uses them); the arm64 ones do not.

## Requirements

On a Mac:

- **Apple silicon, macOS 26+**: Apple's
  [`container`](https://github.com/apple/container) CLI — `brew install container`
- **Intel (2018 or later), macOS 15+**: [`vfkit`](https://github.com/crc-org/vfkit)
  (`brew install vfkit`; `sadbox setup` also fetches a pinned build) and
  Docker installed **and running** — [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/),
  or [colima](https://github.com/abiosoft/colima) with the docker CLI and its
  buildx plugin (`brew install docker docker-buildx colima`) — `sadbox setup`
  builds the guest kernel and the VM disk with it (BuildKit is required).
  Supported since 0.5.0; see [Supported platforms](#supported-platforms)
- **Apple silicon, macOS 15**: Apple's `container` CLI needs macOS 26; use the
  vfkit path instead by setting `SADBOX_DRIVER=vz` on every command (see
  [First run](#first-run)), with `vfkit` and Docker as above
- `git`, and `openssl` on PATH (both ship with macOS / the Xcode command line
  tools) — the egress proxy uses openssl to mint its CA and certificates
- [Bun](https://bun.com) ≥ 1.3.5 — only if you run from source

On Linux:

- `/dev/kvm`, usable by your user (`sudo usermod -aG kvm $USER`, then log in again)
- [Docker](https://docs.docker.com/engine/install/), usable by your user, with
  the buildx plugin (`docker-buildx-plugin` from that repository): it builds
  the VM image and disk (`sudo usermod -aG docker $USER`)
- `git`, `openssl`, `curl`
- optional: `virtiofsd` 1.11 or later (or your user being uid 1000), so agent
  history is kept on the host. Without it the history stays in each VM and is
  copied out before the VM is destroyed.
- Cloud Hypervisor and its guest kernel are fetched by `sadbox setup` (pinned
  versions, into `~/.sadbox/kvm`)

On **Windows 11 x64 (WSL 2, beta)** — run everything below **inside WSL**, not
in PowerShell:

- Windows 11 x64 (Windows 10 and ARM64 are not supported)
- WSL 2 with nested virtualization: `[wsl2] nestedVirtualization=true` in
  `%UserProfile%\.wslconfig`, then `wsl --shutdown`
- `/dev/kvm` present in the distro (if not, see
  [`docs/windows-wsl2.md`](docs/windows-wsl2.md#troubleshooting))
- Docker Engine + `docker buildx` inside the distro, `git`, `openssl`, `curl`
- ~10 GB free; more for projects
- Admin rights **once** to enable WSL/virtualization; after that, per-user

Full guide: [`docs/windows-wsl2.md`](docs/windows-wsl2.md).

## Install

### Windows 11 (WSL 2, beta)

In an **elevated PowerShell**:

```powershell
wsl --install
# add [wsl2] nestedVirtualization=true to %UserProfile%\.wslconfig, then:
wsl --shutdown
```

Inside your WSL distro (Ubuntu or a dedicated `sadbox` distro):

```sh
curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh | sh
sadbox setup
sadbox serve
```

Open **http://localhost:7070** in Windows. WSL forwards `localhost` by default.
The installer checks `/dev/kvm`, Docker, `git` and `openssl`, and prints the
WSL-specific fix when nested virtualization is off.

The release also ships **`sadbox-windows-x64.exe`**, a small launcher:

```powershell
.\sadbox-windows-x64.exe serve    # runs `sadbox serve` in WSL, opens the browser
.\sadbox-windows-x64.exe doctor
```

It uses the `sadbox` distro if present, else the first WSL distro
(`SADBOX_WSL_DISTRO` overrides). Step-by-step, Docker in WSL, Windows folders,
auto-start and troubleshooting: [`docs/windows-wsl2.md`](docs/windows-wsl2.md).

Releasing and testing a pre-release (tag, assets, acceptance checklist, what to
capture): [`docs/windows-wsl2-beta.md`](docs/windows-wsl2-beta.md).

### Option 1 — Homebrew (macOS)

```sh
brew install sgsaravana/tap/sadbox
sadbox setup
brew services start sadbox      # optional: run `sadbox serve` at login
```

The formula installs the release binary and pulls the driver's own tools
(`container` on Apple silicon, `vfkit` on Intel; Docker is still needed for
`sadbox setup` on Intel). `sadbox update` keeps a tap install current with
`brew upgrade sadbox`. How the tap is maintained:
[`packaging/homebrew/README.md`](packaging/homebrew/README.md). If the tap is
not published yet, use the install script below; the tap is populated from this
repository on each release.

### Option 2 — install script (prebuilt binary)

On an Apple silicon Mac (macOS 26+):

```sh
brew install container
curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh | sh
```

On an Intel Mac (macOS 15+), or Apple silicon on macOS 15 with
`SADBOX_DRIVER=vz`:

```sh
brew install vfkit
# Docker Desktop (https://docs.docker.com/desktop/setup/install/mac-install/),
# or colima: brew install docker docker-buildx colima && colima start
# Install/start one of them once before running sadbox setup.
curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh | sh
```

On Linux, install `/dev/kvm` access and Docker first (see
[Requirements](#requirements)).

This downloads the latest release binary for your platform into
`~/.local/bin/sadbox`; the script then checks the tools that host needs
(`container`, or `vfkit` + Docker; `/dev/kvm` + Docker + virtiofsd) and says how
to fix what is missing. If the script says that directory is not on your `PATH`,
add it as shown. To pin a version or change the location:

```sh
curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh \
  | SADBOX_VERSION=v0.9.1 SADBOX_BIN_DIR=/usr/local/bin sh
```

For a pre-release, see
[Installing a beta (pre-release)](#installing-a-beta-pre-release) — the plain
command above always installs the last stable release.

### Option 3 — download the binary yourself

Grab `sadbox-darwin-arm64` (Apple silicon) or `sadbox-darwin-x64` (Intel) from
the [releases page](https://github.com/sgsaravana/sadbox/releases/latest), check
it against `SHA256SUMS`, and put it on your `PATH`:

```sh
bin=sadbox-darwin-arm64                 # Intel Macs: sadbox-darwin-x64
shasum -a 256 "$bin"                    # compare with the line in SHA256SUMS
chmod +x "$bin"
xattr -d com.apple.quarantine "$bin" 2>/dev/null   # browser downloads only
mv "$bin" ~/.local/bin/sadbox
```

The binary is not signed or notarized, so a copy downloaded with a browser is
quarantined by macOS; the `xattr` line clears that. (`curl` downloads, including
the install script, are not quarantined.)

This only installs the supervisor: on Intel (or with `SADBOX_DRIVER=vz`) also
install `vfkit` and Docker, as in [Requirements](#requirements).

On Linux, take `sadbox-linux-x64` (or `-arm64`) the same way, with
`sha256sum` to check it and no `xattr` step.

### Option 4 — from source

For development, or to run changes that are not in a release yet:

```sh
git clone https://github.com/sgsaravana/sadbox.git && cd sadbox
bun install
bun run setup      # same as `sadbox setup`
bun run start      # same as `sadbox serve`  (bun run dev to reload on change)
```

On an Intel Mac this uses the vfkit driver automatically; on Apple silicon with
macOS 15, prefix both with `SADBOX_DRIVER=vz` (see [Requirements](#requirements)).
Docker must be running for `bun run setup`. `bun run compile` builds the same
single-file binary into `dist/sadbox`; the web UI and base-image recipe are
embedded, so it runs without the checkout.

The Homebrew formula is `packaging/homebrew/sadbox.rb`. A release updates it
(`scripts/set-formula.sh`) and publishes it to the tap (`scripts/publish-tap.sh`,
run by the release workflow when `TAP_TOKEN` is set).

### Installing a beta (pre-release)

A tag with a dash — `vX.Y.Z-beta.1` — is published as a GitHub **pre-release**.
It is not `/releases/latest`, so:

- the plain install script keeps installing the last **stable** release;
- the Homebrew formula and the README's "latest release" line stay on stable;
- the beta is only reachable by its tag, from the
  [releases page](https://github.com/sgsaravana/sadbox/releases) under
  **Pre-releases**.

In the commands below, replace the `X.Y.Z-beta.1` placeholder with the tag of
the beta you are installing.

#### Intel Mac (macOS 15+) — beta

Install it beside your stable copy, with its own state directory, so the two
never share a database or VM disks:

```sh
# once: Docker Desktop installed and running, and vfkit
brew install vfkit

# the beta binary, in its own bin dir
curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh \
  | SADBOX_VERSION=vX.Y.Z-beta.1 SADBOX_BIN_DIR="$HOME/.local/bin-beta" sh

export PATH="$HOME/.local/bin-beta:$PATH"
sadbox version                      # X.Y.Z-beta.1

export SADBOX_DATA="$HOME/.sadbox-beta"
export SADBOX_DRIVER=vz             # the default on Intel; explicit is fine
sadbox setup                        # builds the Debian kernel + VM disk (Docker)
sadbox serve                        # http://localhost:7070
```

`sadbox setup` takes a few minutes the first time (guest kernel + base image
disk); later betas reuse Docker's build cache. Keep `SADBOX_DATA` and
`SADBOX_DRIVER` set for every beta command — `doctor`, `serve`, a service, and
so on. When you are done, open a new shell (or drop `~/.local/bin-beta` from
`PATH` and unset both variables), then remove `~/.sadbox-beta` and
`~/.local/bin-beta` to clean up.

To move to a newer beta, rerun the install script with the new
`SADBOX_VERSION` and the same `SADBOX_BIN_DIR`; the data dir is kept.

#### Windows 11 (WSL 2) — beta

Run this **inside WSL**; use the tag's `install.sh` so the WSL-aware installer
is the one you test:

```sh
VERSION=vX.Y.Z-beta.1
curl -fsSL "https://raw.githubusercontent.com/sgsaravana/sadbox/$VERSION/install.sh" \
  | SADBOX_VERSION="$VERSION" SADBOX_BIN_DIR="$HOME/.local/bin-beta" sh

export PATH="$HOME/.local/bin-beta:$PATH"
export SADBOX_DATA="$HOME/.sadbox-beta"
sadbox version && sadbox doctor && sadbox setup && sadbox serve
```

Windows 11 x64 and WSL 2 only. The release also ships
`sadbox-windows-x64.exe`; point it at the beta with `SADBOX_WSL_BIN`. Full
steps, launcher, acceptance checklist and logs to capture:
[`docs/windows-wsl2-beta.md`](docs/windows-wsl2-beta.md).

#### Apple silicon and Linux — beta

Same idea; only the backend differs (Apple `container` on Apple silicon,
Cloud Hypervisor + `/dev/kvm` + Docker on Linux). On Apple silicon running
macOS 15, also `export SADBOX_DRIVER=vz` — there is no Apple `container` there.

```sh
curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh \
  | SADBOX_VERSION=vX.Y.Z-beta.1 SADBOX_BIN_DIR="$HOME/.local/bin-beta" sh

export PATH="$HOME/.local/bin-beta:$PATH"
export SADBOX_DATA="$HOME/.sadbox-beta"
sadbox version
sadbox setup
sadbox serve
```

#### Or download the pre-release binary by hand

```sh
ver=vX.Y.Z-beta.1
mkdir -p "$HOME/.local/bin-beta"
curl -fLO "https://github.com/sgsaravana/sadbox/releases/download/$ver/sadbox-darwin-x64"
curl -fLO "https://github.com/sgsaravana/sadbox/releases/download/$ver/SHA256SUMS"
shasum -a 256 sadbox-darwin-x64    # compare with its line in SHA256SUMS
chmod +x sadbox-darwin-x64
xattr -d com.apple.quarantine sadbox-darwin-x64 2>/dev/null   # browser downloads only
mv sadbox-darwin-x64 "$HOME/.local/bin-beta/sadbox"
```

Use `sadbox-darwin-arm64` on Apple silicon, `sadbox-linux-x64`/`-arm64` on
Linux. The binaries are unsigned like the stable ones; the `xattr` line is only
needed for a browser download.

`gh release download "$ver" -p 'sadbox-darwin-x64'` does the same if you have
the GitHub CLI.

#### What a beta is, and is not

- It reports the pre-release version (`sadbox version` → `X.Y.Z-beta.1`).
- `install.sh` without `SADBOX_VERSION` still gives you stable; a beta never
  becomes `/releases/latest`.
- It may migrate `~/.sadbox` forward. That is why the steps above use
  `SADBOX_DATA`; a beta pointed at your stable data dir can leave the stable
  binary unable to open it.
- Betas can be deleted later:
  `gh release delete vX.Y.Z-beta.1 --cleanup-tag` (or the releases page).

### Linux, with docker compose

The supervisor runs in a container. Each project is still its own Cloud
Hypervisor microVM on the host's KVM, with its own kernel. Only the Cloud
Hypervisor processes that run the VMs live in the container, alongside the
supervisor:

```sh
git clone https://github.com/sgsaravana/sadbox.git && cd sadbox
docker compose build
docker compose run --rm sadbox sadbox setup   # builds the VM image (a few minutes, once)
SADBOX_PASSWORD='choose-a-password' docker compose up -d   # http://localhost:7070
```

- Without `SADBOX_PASSWORD`, the first start generates a password: it is in
  `docker compose logs sadbox` and in `/data/initial-password` in the container.
- It uses the host's network, so port forwards listen on the host directly, and the
  UI stays on localhost unless you set `SADBOX_HOST`.
- The host's docker socket is mounted in to build the VM image. Whoever controls the
  container controls the host.
- Local folders to create projects from must be under `SADBOX_PROJECTS` (default
  `/srv/sadbox/projects`), which is mounted at the same path inside. Projects
  cloned from a git URL need nothing.
- The VMs' Cloud Hypervisor processes live in the container, so the VMs stop when it
  does (an upgrade, `docker compose down`). Their disks are kept in the `sadbox-data` volume:
  start them again from the UI. A native install, below, keeps VMs running
  across supervisor restarts.

### Updating

Your projects, vault, agent logins and history live in `~/.sadbox` and are
kept across updates; nothing there needs to be exported or migrated by hand.

**Installed with `install.sh` or a downloaded binary? One command:**

```sh
sadbox update
```

It checks GitHub for the latest stable release, downloads the matching binary,
verifies the release's `SHA256SUMS`, replaces the binary atomically, rebuilds
the base image and VM disk so new VMs get the current Claude Code, omp and
opencode, and restarts a systemd or launchd service if it finds one. The image
is refreshed even when the supervisor is already current; `--no-image` skips
that. Useful flags: `--check` (report only), `--prerelease` (follow the
pre-release track), `--version v0.6.0` (install an exact release),
`--no-restart`, `--no-image`, `--force`.
A beta build follows pre-releases automatically. Forked builds can set
`SADBOX_REPO=owner/repo`; `SADBOX_GITHUB_TOKEN` avoids GitHub API rate limits.
Homebrew, docker compose and source checkouts are told their own update
command instead of having the binary replaced underneath them. (Homebrew
follows the formula, so `--version`/`--prerelease` are for the install-script
and downloaded-binary paths.)

Or update by hand:

1. **Stop the supervisor**: Ctrl-C on `sadbox serve` (or unload its launchd
   job — see [macOS: run at boot](#macos-run-at-boot-launchd); on Linux,
   `systemctl --user stop sadbox`). Running VMs keep running — agents and
   terminals in them carry on — and reconnect when the supervisor is back.
   (Not under docker compose: there the VMs stop with the container and are
   started again from the UI.)
2. **Install the new version** the way you installed it:
   - install script: run the same command again —
     `curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh | sh`
     (add `SADBOX_VERSION=vX.Y.Z` before `sh` for a given release);
   - downloaded binary: replace it with the new one, as in
     [Option 3](#option-3--download-the-binary-yourself);
   - from source: `git pull && bun install`.
3. **Start it again** — `sadbox serve` (or load the launchd job, or
   `systemctl --user start sadbox`) — and check `sadbox version`. Run
   `sadbox setup` once to rebuild the base image with the new agents (the
   one-command path above does this for you). With docker compose:
   `git pull && docker compose build && docker compose up -d`, then
   `docker compose run --rm sadbox sadbox setup`.

What happens on its own:

- The database is migrated when the new version starts.
- `sadbox update` rebuilds the **base image** (and the VM disk) with the new
  binary — or with the current binary when there is no new release — so the
  next create or rebuild starts with the current agents. Use `--no-image` to
  skip that when Docker is not available, then run `sadbox setup` later. If a
  release changed the image recipe, the first create or rebuild also rebuilds
  it if `sadbox update` did not.

What does not:

- **Existing VMs stay on the image they were built from.** **Rebuild** a
  project to give it the new base image. The base image carries the agents —
  Claude Code, omp and opencode are installed when it is built — so a create
  or rebuild starts with the versions `sadbox update` (or `sadbox setup`)
  last fetched; run one to refresh them. Rebuild keeps the
  project's vault access, network rules, agent history and logins, but
  replaces the VM's disk — sync back or push what you want to keep first.
- The programs sadbox puts in a VM (`sadbox-vault`, git's credential helper,
  the proxy relay) are rewritten when the VM starts, not while it keeps
  running across the update: **Stop** then **Start** a project to give it
  the new ones without a Rebuild.

#### Keeping the agents current

Claude Code, omp and opencode are installed **when the base image is built**,
not while a VM is being created. That is deliberate: a new VM's egress is
block-by-default and nobody is watching its approvals during provisioning.

- `sadbox update` refreshes the base image and VM disk as part of the update —
  including when the supervisor is already current. `--no-image` skips it.
- `sadbox setup` refreshes them on its own, without touching the supervisor.
- Both run Docker/colima on the **host**, so the downloads never go through the
  VM's proxy and need no network approval. Docker must be running.
- Existing VMs keep the agents they booted with; **Rebuild** a project to use
  the new image.

To update inside a **running** VM instead (for example, between image
refreshes), open its terminal and run:

```sh
claude update
bun install -g @oh-my-pi/pi-coding-agent@latest
bun install -g opencode-ai@latest
```

`api.anthropic.com`, `claude.ai`, `downloads.claude.ai` and
`registry.npmjs.org` are allowed by default (a block rule still stops them).
A different npm registry needs its own rule.

To keep the image fresh between supervisor releases, schedule `sadbox setup`
(for example weekly) with cron or a launchd job; Docker/colima must be running
at that time.

Pre-releases are installed and updated on their own track — see
[Installing a beta (pre-release)](#installing-a-beta-pre-release).

## First run

```sh
sadbox setup     # checks dependencies, starts the VM backend, builds the base image (a few minutes, once)
sadbox serve     # http://localhost:7070
```

What `sadbox setup` does per backend:

- **Apple silicon**: starts Apple's `container` service and builds the base
  image.
- **Intel** (the default there): builds the guest kernel + initramfs and the
  base image's disk with **Docker, which must be running**.
- **Linux**: fetches Cloud Hypervisor and its kernel, and turns the base image
  into the disk VMs boot from with Docker.

Run it as yourself, not with `sudo`: the supervisor's state (database, vault,
agent logins, VM disks) lives in `~/.sadbox`. Expect a few GB for the base
image in Docker and its disk under `~/.sadbox` (project disks are sparse and
grow as they are used).

On Apple silicon running macOS 15, no Apple `container` exists; use the vfkit
backend explicitly — the same two commands, and the same prefix for anything
that runs the supervisor:

```sh
SADBOX_DRIVER=vz sadbox setup
SADBOX_DRIVER=vz sadbox serve
```

To keep sadbox running in the background and start it at boot, use
`sadbox service install` on Linux/WSL 2 (a systemd user unit) or a launchd job on a
Mac; both are in [Deploying](#deploying).

The first `sadbox serve` generates a sign-in password, prints it once, and
saves it in `~/.sadbox/initial-password` (see [Sign-in password](#sign-in-password)
below). Use it to sign in, or set your own with `sadbox passwd`. Then, in the
browser:

1. **Create a project** under **Projects**: give it a name and either a local
   folder (a git repository's history comes along; any other folder is copied in
   and committed in the VM), or a git URL to clone. Tick any **vault** items it
   should use (add them under **Vaults**
   first — API keys, tokens, settings). While it is created, the form shows the
   steps and a **Logs** tab with the real command output (git clone, proxy,
   vault and git errors); **copy logs** puts them on the clipboard for a bug
   report. URLs with embedded credentials and token-shaped values are redacted
   before they reach the log.
2. Open **Terminal ↗** and run `claude` (or `omp`, `opencode`). The first time,
   `/login` in Claude: sadbox keeps that login and every VM after this one is
   logged in already (see [Agent logins](#how-it-works)). The first
   requests to each new host wait for your approval — a popup appears right
   in the terminal and editor tabs (and in the **Network** panel on the
   project's page).
   Egress is blocked by default.
3. When you like the result, **Sync ▾ → Pull to local**: the VM's workdir is copied into
   your folder as ordinary, uncommitted file changes — review them with
   `git diff` and commit what you want. Nothing is committed for you, in the VM
   or in your repo, and uncommitted work of yours in the folder is never
   overwritten: the sync stops and lists what is in the way.

`sadbox doctor` reports what is missing if something does not start. sadbox
listens on localhost only by default; see [Deploying](#deploying) before
exposing it to other machines.

To update, see [Updating](#updating). To uninstall, remove the binary and
`~/.sadbox`.

### Sign-in password

The web UI and API need a password (one user). How it is set up:

- **First start**: when no password exists yet, `sadbox serve` generates a
  random one, prints it once in the terminal, and writes it to
  `~/.sadbox/initial-password` (mode `0600`, readable only by you — reading it
  is the proof that you own this machine). Read it with
  `cat ~/.sadbox/initial-password` and sign in. With `SADBOX_DATA` set, the
  file is in that directory instead.
- **That file is only a copy for you to read.** sadbox checks a hash stored in
  `~/.sadbox/auth.json`, never the file, so editing `initial-password` does not
  change the password.
- **Set your own**: run `sadbox passwd` (at least 8 characters; asks twice on
  a terminal). It replaces the password, deletes `initial-password`, and signs
  every browser out. A running supervisor does not need a restart.
- **From the environment**: `SADBOX_PASSWORD=…` makes that the password for as
  long as it is set (for launchd or containers), overriding the stored one —
  `sadbox passwd` warns when it is set. No file is generated then.
- **Forgot it**: run `sadbox passwd` on the machine to set a new one. Or
  delete `~/.sadbox/auth.json` and restart `sadbox serve`: a new password is
  generated and written to `initial-password` again.
- **Off**: `SADBOX_AUTH=off` disables sign-in entirely — only sensible when
  something in front of sadbox authenticates every request.

### CLI

```
sadbox serve     start the supervisor (default)
sadbox setup     check deps, start the VM backend, build the base image
sadbox doctor    report environment health
sadbox service   install | uninstall | status — run at boot (Linux/WSL 2: a systemd user unit)
sadbox passwd    set the sign-in password
sadbox license   print the MITNC-1.0 licence and the liability disclaimer
sadbox version
```

State lives in `~/.sadbox` (override with `SADBOX_DATA`).

## Building & releasing

```sh
bun run compile          # dist/sadbox for this platform
bun run compile:all      # darwin+linux × arm64+x64, plus the Windows launcher
```
Pushing a `vX.Y.Z` tag runs `.github/workflows/release.yml`, which
cross-compiles all five artifacts and attaches them (plus `LICENSE`,
`THIRD_PARTY_NOTICES.md` and `SHA256SUMS`) to a GitHub Release. The tag is the version: the workflow stamps
it into `src/config.ts` and `package.json` before building (via
`scripts/set-version.sh`) and commits the same bump to `main`, so there is no
version to edit by hand. The same commit updates the README's pin examples and
"latest release" line (`scripts/set-readme-release.sh`) and points
`packaging/homebrew/sadbox.rb` at the new release (both download URLs and their
sha256s, via `scripts/set-formula.sh`; the version is read from the URL), then
publishes it to the Homebrew tap
when the `TAP_TOKEN` secret is set ([packaging/homebrew/README.md](packaging/homebrew/README.md)).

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

Everything below works the same on all three. Where this section says `container
exec` (how the supervisor runs a command in a VM), Linux and Intel Macs use the guest agent
over vsock instead.

### Source, folder and sync

- **Source modes** at create: **(a) local folder** — a git repository is
  copied as `git ls-files --exclude-standard` + `.git` → tar streamed over exec
  stdin (only gitignored paths excluded, full history included; the archive is
  not held in host memory), with an optional git remote for push/sync; a plain
  folder (or a repository with no commit yet) is copied file by file — minus
  build output (`node_modules`, `dist`, `.venv`, `target`, …) and whatever its
  `.gitignore` names — and gets a first commit in the VM, so its workdir is
  still a repository on a `sadbox/<name>` branch. A `.sadboxignore` at the
  top of either kind of folder works like a `.gitignore` (including `!` lines)
  and is applied to every create, rebuild and push;
  or **(b) git repository** — omit the folder and give a remote URL
  (+ token for private) and the VM **clones** it into the workdir. A cloned
  project starts with no local folder, so it pushes to the remote from inside
  the VM — or you **connect a local folder** to it later (detail page → Folder
  & git → *Connect a folder…*) and use **Sync back** like any other project.
  The folder can be a git repository or any other folder.
  or **(c) empty VM** — neither: the workdir starts empty and repositories are
  cloned into it from the terminal (signed in by the vault). The page is not
  stuck that way: it says whether the workdir itself is a repository yet, and
  offers **Make it a repository…** (a `git init` on `main` — nothing is
  committed), then **Connect a remote…** and **Connect a folder…** as for the
  other modes. An `origin` added or changed in the terminal is adopted on the
  next refresh, so the page, the vault's token binding and a Rebuild follow
  the VM; a workdir with an origin counts as a source, and a Rebuild re-clones
  it instead of starting empty. Repositories cloned into a workdir that is not
  a repository itself are listed on its page with their branch and remote —
  commit and push those from the terminal.
- **Env files never enter a VM**: `.env` and `.env.*` (`.env.local`,
  `.env.production`, …) at any depth, and anything under a `.env` directory,
  are left out of every copy into a VM — create, rebuild and push. Put what
  they hold in a vault.
- **Push to VM** (the other way from *Pull to local*): copies the folder's changed
  files into a running VM as uncommitted changes, the same files a create
  would copy (and the same ignore rules). Size and mtime are compared first,
  so only candidates are hashed and an unchanged push reads no file contents;
  what travels is streamed into the VM, with progress events for a large copy.
  A file the folder no longer has stays in the VM; uncommitted work in the VM
  that exists nowhere else is not overwritten unless you say so.
- **Sync back** (**Sync ▾ → Pull to local**) makes the folder's files match the VM's workdir — committed
  or not, minus gitignored files — and commits nothing: not in the VM (the
  agent's branch, index and loose changes stay as they are) and not in your
  folder (its own `.git` is never written to). You review and commit.
  - Only files that changed since the last sync are written; files the project
    deleted are removed; files it never had are left alone.
  - A file with uncommitted edits in the folder that the VM also changed — or
    a file of yours sitting where a new project file would go — is **not**
    overwritten: the sync stops, lists those files, and offers to overwrite
    them. A file your repository has committed is replaced by the VM's version
    (it shows up in `git diff`; your version stays in the history).
  - What the folder was last given is tracked in `~/.sadbox/sync/<id>.git`.

  A connected folder is only where work goes: **Rebuild** still re-clones the
  remote.

### Terminal and editor

- **Terminal**: xterm.js ⇄ WS ⇄ a PTY in the VM running `tmux new -A -s main`
  (on a Mac, `container exec -it` under `Bun.spawn({terminal})`; on Linux, the
  guest agent's PTY over vsock). Sessions live in the VM and
  survive supervisor restarts. A **Start** after a stop also puts back the tmux
  windows, panes and working directories the VM had, when **Settings → Restore
  each VM's terminal workspace** is on. With **Resume the agents in their
  restored panes** on as well (the default), each agent pane runs its own resume
  command and the conversation opens where it was; nothing is sent to it.
  With that off, the pane is a shell in its old cwd and the
  **Agent Sessions (N)** list resumes the conversation.
  Scrollback is not kept. **🔗 Links** in the toolbar lists every link
  currently on the terminal with **Open** and **Copy** buttons — use it for
  sign-in URLs (e.g. when authorizing an agent's provider): a long URL that a
  full-screen program wraps over several rows, often inside a drawn panel, is
  put back together, which selecting it by hand does not do reliably (a URL
  copied with its tail missing fails with errors like *"Invalid
  code_challenge_method: missing"*). tmux runs with `mouse on`, so to select
  other text hold **⌥ and drag** — this forces a native selection despite
  mouse-reporting mode, and finishing the drag copies it. A selection that is
  just one URL — broken over several rows, panel borders included, or only
  its first row — is copied as the complete link. **⌘C**/**⌘V** (or
  Ctrl+Shift+C/V) copy the selection and paste. On a phone, **swipe up or down
  to scroll**: tmux scrolls its own history for it (it enters copy mode, which
  **Esc** or scrolling back to the bottom leaves), and the key row just above
  the on-screen keyboard sends **Esc**, **Tab**, **^C**, **^D** and the arrow
  keys, which a phone keyboard cannot type — **⌨** brings the keyboard back
  after a tap elsewhere.
- **Editor**: **Editor ↗** opens the project's workdir in its own tab — a
  file tree, tabs, syntax highlighting (One Dark, ~55 languages), find
  (**⌘F**), go-to-file (**⌘P**, over everything git tracks or would add), save
  (**⌘S**), and new/rename/delete. Like the terminal it needs nothing running
  in the VM: each read or save is a short command run in the VM. The agent edits the
  same files, so a save is refused if the file changed in the VM since you
  opened it (reload, or overwrite deliberately), and an unedited tab picks up
  the agent's changes when you return to it. It is an editor, not an IDE — no
  language server, debugger or project-wide search — and it handles UTF-8 text
  files up to 2 MB.

### Git in the editor

- **Git in the editor**: everything below runs `git` inside the VM, on the
  VM's repository, as the VM's git identity (`sadbox project <name>`). Nothing
  here touches your local folder — that is still **Sync back**.
  - **Colours**: the tree is coloured by git state as in Zed — green for new
    files, amber for changed ones, blue for renamed, red for conflicts, grey
    for ignored, with folders taking the colour of what changed inside them —
    and follows the agent's work as it happens (checked every 5 s). Tab labels
    carry the same colours; a tab whose file changed in the VM under your
    unsaved edits is amber and italic.
  - **Changed lines**: the gutter marks every line that differs from the last
    commit, as you type — green bar = added, amber bar = modified, red wedge =
    lines removed there. Click a mark to see what the lines were, and
    **Restore** them.
  - **Staging**: the same panel has **Stage**, which puts just that change in
    the next commit; a staged change's mark is hollow, and clicking it offers
    **Unstage**. **Stage file** / **Unstage file** in the status bar does the
    whole open file. Staging saves the file first, so what is staged is what is
    on disk.
  - **Commit**: ✓ above the tree opens the commit box — every changed file
    with a checkbox (ticked = staged, a dash = partly staged), **Stage all** /
    **Unstage all**, a message, and **Commit** (⌘↵). Only what is staged is
    committed. **Amend last commit** rewrites the previous commit instead:
    what is staged joins it and its message is replaced (with nothing staged
    it only rewords).
  - **Push**: for a project with a git remote, **Push** in the commit box
    sends the VM's branch to `origin` from inside the VM — with the VM's
    credentials and through the proxy, so your network rules and approval
    popups apply. A push the remote rejects (it has moved on, or you amended a
    pushed commit) can be repeated with `--force-with-lease` after a
    confirmation.
  - **Branches**: the branch name at the left of the status bar opens a
    picker — the VM's branches, the ones only on the remote (picking one
    creates a local branch tracking it), or type a new name to create a branch
    from where the VM is. Uncommitted changes come along as with `git switch`;
    if they would be overwritten git refuses and nothing is lost. Tabs with
    unsaved edits must be saved or closed first.
  - **Stash**: **Stash** in the commit box puts every uncommitted change away
    (new files too, unsaved tabs are saved into it) and leaves the workdir at
    the last commit. Stashes — including ones made in the terminal — are
    listed there with **Pop** (bring back and remove; kept if it does not
    apply cleanly) and **Drop**.
  - **Discard**: ↶ on a file's row in the commit box puts that file back as
    last committed (a new file is deleted); **Discard all** does it for the
    whole workdir. Both ask first and cannot be undone; ignored files are
    never touched.

  Not there: stashing or pushing a selection, "apply" without removing a
  stash, merge/rebase, history, word-level diff. Use the terminal for those.

### Approvals while you work

- **Approve where you are working**: when something in the VM asks for a host
  no rule covers, the proxy holds the request and a popup appears on the
  terminal and editor tabs with the method, URL and a countdown. **Allow** it
  for just that request, 1 / 5 / 30 minutes, an hour, or always — or **Deny**
  it (once, or "always block"). The command is waiting meanwhile and continues
  as soon as you answer; unanswered requests are denied after 2 minutes. The
  same prompts still appear on the project's detail page, and answering in one
  place clears the other.

### Agents baked in

- **Agents baked in**: Claude Code, [omp](https://omp.sh), and
  [opencode](https://opencode.ai) are installed in the base image (plus Bun +
  git + vim + ripgrep + jq). Run `claude`, `omp`, or `opencode` in the
  terminal. The new-project form lists what a VM ships with and their versions
  (probed from the base image via `/api/toolchain`); the detail view's **Tools
  & apps** card probes the *running VM* itself, so an older VM correctly shows
  which tools it's missing.
- **The VM knows its project's name.** Every shell sources
  `~/.sadbox/net.env`, which exports `SADBOX_PROJECT` and `SADBOX_PROJECT_ID`,
  so an agent started in the workdir can call the work by its own name instead
  of inventing one. It is written at create and again on every start, so an
  existing VM gets it on its next boot — no rebuild needed.

### Optional apps

- **Blender** and **Docker** can be installed in a VM, on top of the base
  image, from the new project form or later from the project's detail view
  (start the VM first). The detail view probes the running VM, so it shows
  whether each one is there and which version. It lives with the
  installed-tool list in the detail view's **Tools & apps** card; **Update**
  runs the VM's package update and installs the newest version its Debian
  release has, and removal is there too.
  - **Blender** is for headless work — render, bake or run Python from the
    terminal, for example `blender -b scene.blend -f 1`. The VM has no
    desktop.
  - **Docker** installs the Docker Engine, CLI, Compose and Buildx. The guest
    has no systemd, so sadbox starts `dockerd` after install, after an update
    and on every VM start; the socket is opened to the agent user, so
    `docker ps` works without `sudo`. The daemon inherits the VM's proxy
    settings, so image pulls go through the egress proxy. The Cloud
    Hypervisor guest kernel does not carry Docker's netfilter/bridge modules,
    so there the daemon starts without bridge networking: run containers with
    `--network=host`, and they share the VM's network (sadbox port forwards
    and named routes reach them); on kernels with the modules, Docker's bridge
    works as usual.
  - The choice is kept on the project: **Rebuild** installs it again in the
    fresh VM. Packages come from Debian (4.3.2 for Blender and 26.1 for
    Docker on the current trixie image) and apt runs through the proxy with
    the provisioning window open, so no approval prompt appears mid-install.
  - The catalog lives in `src/core/apps.ts`; adding an app there puts it on the
    create form and every project page. An app that needs a daemon declares
    how to start, stop and probe it there too.

### Vaults

- **Vaults** (*Vaults* tab): one list of **variables** and **secrets**, typed
  `string` / `number` / `json`, encrypted at rest (AES-256-GCM) in SQLite. A
  variable's value shows in the list; a secret's shows `••••` and an eye icon
  that reveals it (each reveal is logged). Each item is given to the projects
  you tick — on the item, on the create form, or from a project's **Vault…**
  button (the dialog masks secret values and proxy placeholders until the eye
  is clicked) — and has a **mode**:
  - **proxy**: the VM holds a **placeholder** shaped like the token
    (`ghp_sbx…`, same prefix and length), different in every VM and stable
    across restarts. The item lists the hosts it may be sent to (**bindings**:
    `api.github.com`, `*.example.com`, optionally a path like `/v1/*`, a method,
    a header; presets for GitHub, Anthropic, OpenAI). When a request carries the
    placeholder in a header — `Bearer`, `token`, `x-api-key`, or inside git's
    `Basic` auth — over https to a bound host, the proxy swaps in the real
    value; opt in per item to have it swapped in the **URL** and the **body**
    too (JSON, forms, text; up to 1 MiB; a `number` / `json` item becomes a
    typed JSON value). A real value coming back is swapped to the placeholder in
    response headers **and bodies** (streamed, so SSE is not delayed). Sending a
    placeholder to any other host **asks first** (🔑 approval: allowing for a
    window or always adds a binding); over plain http it is refused. Changing
    the value takes effect on the next request. A project with access to a
    proxy item is also **allowed to its bound hosts** (same host, path, method
    and expiry), so `git clone` works without adding network rules; these
    allows show read-only under Network → Rules (🔑 vault · NAME) and go with
    the binding or the access. A block rule still wins over them.
  - **fetch at runtime**: nothing is in the VM until a program asks —
    `sadbox-vault get NAME` (`--json` for the typed value; `sadbox-vault list`
    shows what the VM may use, without values), or
    `http://vault.sadbox.internal/v1/NAME`. The proxy answers that itself, for
    projects ticked for the item only. A **secret's** first fetch from a project
    waits for your answer (once / a window / always, like network approvals;
    "always" can be taken back on the item's card); a variable is served without
    asking. Every read is in the project's request log (name, never the value).
    A proxy item is never served this way.

  Secrets created before Vaults were migrated: proxy ones kept their bindings;
  ones that were written into the VM's env file became fetch items that keep
  being written there (`~/.sadbox/env`, readable in the VM) until you turn
  **+ env file** off on the item. A VM can never reach sadbox's own API — the
  proxy refuses this machine before any rule — so the reveal endpoint is out of
  its reach.

### Agent logins and history

- **Agent logins** (*Agents* tab): sadbox keeps the agents' logins and puts them
  into each VM at create, rebuild and start, so you log in once.
  - **Claude Code** (claude.ai login): run `/login` in any VM. sadbox makes the
    token exchange itself and keeps the tokens; the VM's
    `~/.claude/.credentials.json` holds **placeholders** with an expiry years
    away. The proxy swaps in the real access token only in the `Authorization`
    header and only to `api.anthropic.com`. sadbox refreshes the login ahead of
    expiry; a refresh a VM asks for is answered by sadbox (at most one real
    refresh a minute), so no VM ever holds a real token or can invalidate the
    others' by rotating it. A VM that already had a real login is taken over
    within five minutes (or at its next start). If a refresh is refused, the Agents page says so — log in
    again in any VM. **Refresh now** and **Forget** are on the page.
  - **API keys** you enter in `omp` or `opencode` are captured from running VMs
    (every five minutes, and when a VM starts) and put into the others. For a provider sadbox knows the
    host of (Anthropic, OpenAI, DeepSeek, OpenRouter, Groq, xAI, Mistral,
    Moonshot, Together) the key is kept in the **vault** as a proxy item for
    that host, and VMs get a placeholder — the proxy swaps the real key in on
    the provider's own requests, so the key is never readable in a VM. Any
    other provider's key is copied in readable, like a key you typed there.
    A provider's item is named after its usual variable (`DEEPSEEK_API_KEY`,
    …), and also serves any project it is applied to. Their **OAuth** logins
    are not shared (a copy stops working once another VM refreshes it): log in
    per VM.
  - **Apply to running VMs** copies the current logins in now.
- **Updating the agents**: the base image carries the versions — `sadbox update`
  (or `sadbox setup`) refreshes it for the next create or rebuild. In a running
  VM, the detail view's **Tools & apps** card checks the latest releases
  (Claude Code, omp, opencode and Bun) every few minutes, compares them with
  the installed versions, and offers an **Update** button (plus **Update all**
  when more than one is behind). The update runs in the VM; if it needs a host
  the proxy is not already letting through, the approval appears in the same
  card (and in the Network panel). The same commands are available in the
  terminal: `claude update`,
  `bun install -g @oh-my-pi/pi-coding-agent@latest`,
  `bun install -g opencode-ai@latest` and `bun upgrade`.
  `api.anthropic.com`, `claude.ai`, `downloads.claude.ai` and
  `registry.npmjs.org` are allowed by default.
- **Pinning base-image versions** (*Settings → Base image*): Claude Code, omp,
  opencode, Bun, Node.js and nvm each show the version in the current image and
  the latest upstream release. Leave a field empty for the latest release when
  the image is built (the LTS line for Node.js); nvm always names its own
  release. **Save versions** stores the pins and **Rebuild image** builds the
  image now — new VMs use it, while existing VMs keep their own copy until a
  **Rebuild**. **Apply pins to running VMs** installs the pinned agent tools in
  every running VM straight away (one at a time; Node.js and nvm need a Rebuild).
  Pins are part of the image's recipe, so creating a project after a change
  rebuilds the image first even if you did not press the button.
- **Agent history**: Claude's projects, file history and prompt history, omp's
  sessions and history, and opencode's database and snapshots live on this
  machine under `~/.sadbox/agents/history/<project id>/`, mounted into that
  project's VM only. A project's history survives its **Rebuild** and
  **Destroy**, but is never handed to another project — creating a new
  project under the same name starts with a fresh store. A VM created before
  history was mounted has its history copied out on its first rebuild; a VM
  created before history was keyed by project id keeps its old
  name-keyed store until that rebuild or destroy, when it moves to the id.
  On Linux the mount needs virtiofsd (see [Requirements](#requirements));
  without it the history stays on the VM's disk and is copied out to the
  project's store before a rebuild or destroy, but a new VM starts without
  it. Stored history is listed on the Agents page with **Delete** (not while
  a live project has it mounted). Logins are never part of it.

### Git setup and sync-back

- **Git setup** (optional, at create or later from the project page): give a
  remote URL + access token and the project's `origin` is pointed there. The
  token becomes a **proxy vault item** the project is given — `GITHUB_TOKEN`
  bound to `github.com`, `api.github.com` and `uploads.github.com`;
  `GITLAB_TOKEN` to `gitlab.com`; `GIT_TOKEN` to any other remote's host —
  so the VM holds only its placeholder: git's credential helper signs in with
  it and the proxy swaps in the real token (and `gh` finds the placeholder in
  `GITHUB_TOKEN`). An item with the same name and value is reused; a new token
  updates the project's own item, or moves the project to a new one when the
  item is shared. Projects from before this had the token in the VM's
  `~/.git-credentials`: it moves to the vault, and the file is deleted, at the
  supervisor's next start (a stopped VM: when it starts).
- **Sync-back**: the guest records its workdir as a snapshot commit on a hidden
  ref (throwaway index — branch and working state untouched) → `git bundle`
  over exec stdout → fetched into a private repo whose work tree is the folder
  → `git checkout` there writes the changed files; a diffstat is returned to
  the UI.

### Project detail view

- **Detail view**: per project, live CPU %/memory/disk/network/process usage
  (from the VM backend — `container stats` on a Mac, Cloud Hypervisor's
  counters and the guest agent on Linux — plus in-guest probes), workdir size, tmux session/window
  counts and attached-terminal count, the branch the VM has checked out now
  and its dirty state (the projects list shows the live branch too; for a
  stopped VM it is the last one seen, kept in the database), and folder/remote
  info: where the workdir came from, whether it is a repository of its own
  (with a way to make it one), its origin, a connected folder, and the
  repositories cloned into it when it is not — plus the live **Network** panel
  (below). The summary row also has a
  **Base image** card: the image name, the versions of the tools baked into it
  (Node, npm, nvm, git, vim, ripgrep, jq, tmux) and the project's extra apt
  packages; these are display-only and refresh with the image (`sadbox update` /
  a Rebuild). A running VM's versions are probed from the VM; while it is
  stopped (or before that probe answers) the card shows the base image's own
  toolchain, so it is never blank. A **Resources** graph below the panels plots CPU, memory, disk and
  network bandwidth (RX + TX throughput) over **3 minutes, 15 minutes, 1 hour
  or 12 hours**. The 3-minute view samples about every 1.5 s while the page is
  open; longer ranges use samples the supervisor keeps for about 12 hours
  (taken every 30 s, plus the finer live points when the page is open) and are
  downsampled for drawing. Hovering a chart shows the value and time at that
  point. The **Tools & apps** card below it has two sections: the agent tools
  (Claude Code, omp, opencode and Bun), checked against their latest releases
  with an **Update** button, and a **↻ Refresh** that re-probes the VM and
  re-checks every latest release; and the optional apps that can be added,
  updated and removed.
  **Agent Sessions (N)** opens this project's conversation list (Claude Code,
  omp, opencode) in a dialog, with each one's last use and working directory;
  **Open** starts the VM first if it is stopped, then opens the conversation,
  and **Delete** removes it from the project's store (conversation only, not
  the project's whole history).
  If workspace restore already resumed it in its old pane, that pane is
  selected instead of starting a second instance; otherwise it gets a new tmux
  window. This and the workspace restore under
  [Terminal and editor](#terminal-and-editor) are the first three phases of
  [research/19](docs/research/19-session-restore.md); only the optional Linux
  snapshot remains.
  The buttons along the top are **Terminal**, **Editor**, **Sync ▾** (once a folder
  is connected: *Pull to local* and *Push to VM*), **Power ▾** (*Stop* or
  *Restart* while running; **Start** when stopped) and **Manage ▾**
  (*Rebuild…* and *Destroy…*, each asking for confirmation). **Vault…** sits in
  the **Access** card next to named routes, port forwards and links. The project
  cards on the list carry only **Details**, **Terminal** and **Editor**.
  **Stop** (solid red) shuts the VM down and keeps its disk — files,
  installed packages and logins — while agents and terminals in it end;
  **Start** (blue) boots it again and, with workspace restore on (Settings),
  recreates the tmux windows, panes and working directories it had; with agent
  resume on, each agent's conversation opens in its restored pane. **Restart**
  stops and boots it again in one step (the disk is kept, so a restart does not
  wait for a workdir copy).
  **Change…** next to Memory or CPUs gives
  that one VM more (or less) memory or more/fewer vCPUs: a running VM is shut
  down and booted again with the new size, so agents and terminals in it end,
  while its files, installed packages and logins stay.
  A **Rebuild** action destroys the VM and recreates it from the
  project's original source (local folder re-copied at its current HEAD, or the
  git remote re-cloned), keeping the project's vault access, network rules,
  agent history and logins. The old VM's **workdir is copied to this machine
  first** (`~/.sadbox/backups/<project>/`, the newest `SADBOX_BACKUP_KEEP`
  kept), so unsynced work is recoverable rather than lost; if that copy cannot
  be made the rebuild stops instead of destroying it, and only a second,
  explicit confirmation goes ahead without it. That matters most for a project
  created **empty**, which has no source to re-create anything from: a rebuild
  starts it empty again. **Destroy** takes the same copy first, and a **Stop**
  takes one too when the workdir changed since the last copy — which is how
  work done outside an agent (a `sed`, a `rm`, a script) is covered at all.
  The detail view's **Workdir backups** row shows how many are kept; hover the
  count for the latest time, its size and where the copies live, and use
  **Restore…** to write one back over the workdir (files it does not hold are
  left alone) — the work it replaced is kept as a new backup first. A project
  that keeps **running** is covered too: every `SADBOX_BACKUP_EVERY_MIN`
  minutes (60) its workdir is copied if anything in it changed. The
  supervisor's **own database** gets the same treatment — `VACUUM INTO` at boot
  and every `SADBOX_DB_BACKUP_HOURS` (24) to `<data dir>/backups/db/`, the
  newest `SADBOX_DB_BACKUP_KEEP` (7) kept — so a bad migration or a corrupt
  file does not take projects, vault items and rules with it (`sadbox doctor`
  shows the last one). Rebuild uses the
  **current** base image, so a project created before a tool was baked in (e.g.
  opencode) picks it up on rebuild.

### Performance and tuning

Provisioning is batched: a create makes one guest pass for workdir/history
ownership, links and shell hooks, one for the CA, guest tools, relay and
`net.env`, and one `apt-get update` for all extra/optional packages; on KVM and
vz the shares are mounted together. Source copies and pushes stream the archive
and compare size/mtime before hashing (a `.sadboxignore` works like a
`.gitignore`). The editor polls git status every 12 s (and on window focus),
fetches the HEAD version only for the visible tab, and leaves ignored files out
unless asked. Detail panels are only redrawn when their content changes; the
activity table at most four times a second; chart hover redraws just the canvas
under the pointer. The terminal keeps 10 000 lines and caps input the socket
cannot take.

The detail view's guest probe (workdir size, `git status`, tmux counts) is
cached and refreshed behind the page. An open detail view now receives its
state and resources over one server-sent event stream (`/api/projects/:id/live`),
so it makes no periodic requests for its state or resources while connected —
the stream closes while the tab is hidden, and a dropped stream falls back to a
30 s poll. The graph samples
at most once every few seconds — a busy VM is not probed four times a second. Egress rules,
vault metadata and DNS answers are cached for a couple of seconds inside the
proxy and invalidated by any rule, binding or access change, so a block or an
approval still applies to the very next request. Static files are gzipped and
served with an `ETag` (a repeat load is a `304`). Toolchain versions in a VM
are refreshed every five minutes and probe only the four tools that can change
in place; logins are captured on the same cadence. Forwards, routes and links
go through one relay process per VM rather than a fresh process per connection.

| Variable | Default | What it does |
|---|---|---|
| `SADBOX_PROBE_TTL_MS` | `30000` | How long a project's detail probe is reused (5s–120s) |
| `SADBOX_STATS_MIN_MS` | `3000` | Smallest gap between two CPU/memory samples of one VM |
| `SADBOX_BRANCH_TTL_MS` | `30000` | How long a project's checked-out branch is trusted (5s–120s) |
| `SADBOX_EVENTS_DAYS` | `30` | Retention of the `events` table (create/destroy progress logs) |
| `SADBOX_PROXY_CACHE` | `1` | Set `0` to turn the proxy's rule/credential/DNS caches off |
| `SADBOX_PERF` | unset | Set `1` for `/api/perf`: per-endpoint and per-driver timings, cache hits/misses, disk-clone time and the supervisor's own CPU (`self.cpuPercentOfOneCore`) |
| `SADBOX_FAST_EXEC` | `1` | Run guest commands through the agent in macOS `container` VMs; the CLI is the fallback for images without it. Set `0` to force the CLI |
| `SADBOX_PERSISTENT_RELAY` | `1` | Carry forwards, routes and links through one relay process per VM (over the guest agent) instead of one process per connection. Set `0` to force the old `exec` bridge |
| `SADBOX_PERSISTENT_RELAY_MAX` | `256` | Most connections the guest relay carries at once per VM (8–4096) |
| `SADBOX_FORWARD_SCHEME` | `http` | Scheme the UI opens a port forward with. `http` matches the listener (it is plain HTTP); `auto` follows the UI's own scheme, for a reverse proxy that terminates TLS for the forward ports too; `https` forces it. `auto`/`https` want `SADBOX_FORWARD_HOST=127.0.0.1` so the proxy can own the public address and port |
| `SADBOX_WS_EGRESS` | unset | Host capability for outbound **WebSocket** (`wss://`) connections. The normal switch is **Settings → Features** (default on from v0.8.0); `0` is a hard off the UI cannot override, `1` forces it on for existing deployments. A project also needs a grant from its Network panel (expires, 1 h cap) and a `ws` rule per host; only `wss` is accepted |
| `SADBOX_WS_MAX_MIN` | `60` | Longest a project's WebSocket grant (and a `ws` rule) may last |
| `SADBOX_WS_MAX_SOCKETS` | `8` | Open WebSocket connections per project (each holds one guest carrier for its life) |
| `SADBOX_WS_IDLE_MS` | `1800000` | Close a WebSocket with no bytes either way for this long |
| `SADBOX_WS_RATE_KBPS` | `2048` | Sustained bytes/s per socket (KB/s); above it the socket is closed |
| `SADBOX_WS_MAX_MB` | `512` | Total bytes each way per socket before it is closed |
| `SADBOX_WS_URL_CREDENTIALS` | `warn` | `warn` (default) or `block` a WebSocket URL whose query/path carries a credential-like value. Values are masked in the log either way |
| `SADBOX_WS_UPSTREAM_CA` | unset | Extra CA (PEM path) trusted for the upstream side of a WebSocket, on top of the system roots — for a private CA in front of a realtime service. Verification is never disabled |
| `SADBOX_BACKUP_KEEP` | `3` | Workdir backups kept per project: a rebuild and a destroy copy the VM's workdir to `<data dir>/backups/<project>/` first, and a stop copies it when something changed. `0` turns the copy off |
| `SADBOX_BACKUP_EVERY_MIN` | `60` | Also copy the workdir of each **running** project this often, when it changed since the last copy (0–1440; `0` turns it off) |
| `SADBOX_DB_BACKUP_HOURS` | `24` | Copy the supervisor's own SQLite database to `<data dir>/backups/db/` this often, and at boot (`0` turns it off) |
| `SADBOX_DB_BACKUP_KEEP` | `7` | Database copies kept (0–100; `0` turns the copy off) |
| `SADBOX_KVM_OVERLAY` | `raw` | Linux/KVM only: `qcow2` would keep each project's disk as an overlay on the image's (needs `qemu-img`). Not usable yet: Cloud Hypervisor v54 rejects a qcow2 with a backing file — see `docs/TODO.md` |

### Network proxy and isolation

- **Network proxy** (egress control): every VM routes its HTTP(S) through the
  supervisor. The proxy MITM-terminates TLS with a per-supervisor CA that each
  VM trusts (installed into the guest trust store + `NODE_EXTRA_CA_CERTS` at
  create), so it sees full URLs, headers, and bodies. It is **block-by-default**:
  a request with no matching rule is *held* while the detail view prompts for
  approval — **Allow once / 1m / 5m / 30m / 60m / forever**, or **Block**.
  The agents' own hosts — `api.anthropic.com`, `claude.ai`,
  `downloads.claude.ai` and the npm registry (`registry.npmjs.org`, for omp
  and opencode) — are allowed without a rule (a block rule still stops them).
  Timed
  and forever answers persist as rules so the host isn't re-prompted. Rules
  (allow/block by host `*.example.com`/`*`, optional path glob + method) and
  header rewrites (set/remove on request or response) are **global** (all VMs)
  or **per-project**. A `set` value can be a literal or drawn from a **vault
  item** (one the project may use) — so a real token can be injected per-host (e.g.
  `Authorization` for `api.anthropic.com`) while never living inside the VM. The
  detail view's **Network** panel streams activity live over SSE, in tabs:
  **Activity** (grouped by host — requests, results, which rule lets it through,
  vault items used, one-click allow/block; or every request, filterable),
  **Rules** (this project's and all projects', each movable to the other side
  in one click; expired timed rules folded away) and **Header rules**. An
  **Internet on/off** switch in the panel's header cuts the VM off completely:
  every request and CONNECT is refused before rules, approvals or vault items are
  looked at, held approvals are denied, and it stays off across restarts.
  Every request is also **stored** (SQLite `net_requests`, written in 1-second
  batches) and kept for **7 days** — `SADBOX_NET_LOG_DAYS` keeps it longer,
  never shorter; older rows are pruned at startup and hourly. Activity's by-host
  view can span the last 24 hours or 7 days, "All requests" pages back through
  it, and the live view refills from it after a restart. Stored: method, host,
  path, status, decision, sizes, timing, and the *names* of vault items used — no
  headers or bodies, and never a secret value. Wiring: guest tools honor
  `HTTP(S)_PROXY` → `net` proxy on the host catches `CONNECT`, MITMs via a
  per-host `https` server, filters/rewrites, forwards upstream, logs.
  **Isolated, not advisory:** a VM has **no network interface at all** — only
  its own loopback. It cannot reach the internet, this machine, your LAN or
  another VM, whatever runs in it and as whichever user (root included); there
  is nothing to route around. This is the design, not a guarantee — see
  [Known limitations](#known-limitations-v0) for where it does not hold. Its
  single way out is a private socket to the proxy: a small relay on the VM's
  loopback (what `HTTP(S)_PROXY` points at) hands each connection to one the
  supervisor has dialed in, so the proxy always knows exactly which project is
  asking. The proxy then decides everything:
  - **the internet** — by your rules and approvals, as above;
  - **this machine** (loopback or any of its addresses) — only with an allow
    rule that names exactly that host; `*` and `*.suffix` do not count, and
    loopback plus sadbox's own ports stay closed. This is what lets a VM reach
    a service such as git that the host itself publishes through Caddy;
  - **your LAN** (private and link-local ranges) — only with a rule or approval
    that names that host; a catch-all `*` rule does not cover it.

  Destinations are judged by the address they resolve to, and the connection
  is made to that same address, so a hostname cannot be used to dodge this.
  Only HTTP(S) leaves a VM — no DNS, SSH or other protocols (use `https://`
  git remotes). A VM that cannot be wired to the proxy fails to create. The
  supervisor's own setup traffic (cloning the repo, extra apt packages and
  optional apps) goes
  through the proxy too, is logged, and skips the prompt only while setup
  runs. If the supervisor restarts, running VMs wait and carry on; if the
  relay in a VM dies, it is restarted within about half a minute. On a Mac,
  projects created before this still sit on Apple's NAT network with direct
  internet — the detail view marks them **not isolated** — until you
  **Rebuild** them, and `SADBOX_NETWORK=default` opts new projects out. Linux
  VMs are always isolated: the KVM driver has no VM networks to opt into.

### Port forwards, named routes and project links

On a project's detail view these are three tabs of one **Access** card:
**Named routes**, **Port forwards** and **Links**.

- **Named routes** (inbound HTTP): give a port in the VM a name and open it at
  `<name>.<SADBOX_ROUTE_DOMAIN>` — for example `sample.sadbox.internal.example.com`
  — with no extra host port. One listener (loopback `127.0.0.1:7072`) serves
  every name; Caddy routes the wildcard to it. The app runs at `/` on its own
  origin, so it needs no base-path configuration and never sees the web UI's
  session cookie. Set `SADBOX_ROUTE_DOMAIN` (e.g. `sadbox.internal.example.com`)
  and route `*.<domain>` to `127.0.0.1:7072`; without it the feature is off and
  no port is opened. A route is **🔒 sign-in** (the default) or **🔓 anyone**,
  exactly like a forward, and `/__sadbox/auth` is sadbox's path, not the app's.
  Names are DNS labels; `sadbox`, `www`, `api`, `admin` and a few others are
  reserved. HTTP and WebSockets only (a database or SSH still uses a port
  forward). A Vite dev server in the VM is told the whole route domain through
  `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` (in the project's `~/.sadbox/net.env`),
  so `<name>.<domain>` is accepted without editing `vite.config.js`; a dev
  server that was already running needs a restart from a shell that has read
  `~/.sadbox/net.env` (a new terminal tab, or `source ~/.sadbox/net.env`).
  A **path** form (`sadbox.example.com/sample`) is deliberately not offered:
  it breaks root-absolute URLs in normal apps and would put the app on the
  UI's origin, where it could call sadbox's API with your session — see
  [`docs/research/17-named-routes.md`](docs/research/17-named-routes.md).
- **Port forwards** (inbound): on the detail view, map a port on the supervisor
  host to a port inside the VM (e.g. host `8080` → VM `8000`) and open the app
  the agent is running at `<supervisor-host>:8080`. Since a VM has no network
  address, each connection is carried into the VM by the supervisor and
  connected to the VM's own loopback — so it reaches whatever listens on that
  port, bound to `127.0.0.1` or `0.0.0.0` alike, for HTTP, WebSockets or any
  other TCP. The connection goes through one long-lived guest relay (over the
  guest agent, so no process is started per request; a VM from an image without
  the agent falls back to `container exec`). Forwards persist across supervisor
  restarts and rebuilds and are removed with the project. They listen on all
  interfaces of the host, so a forward is reachable on the **same domain as the
  web UI** with just the port changed (`http://sadbox.internal.example.com:8080`),
  even when the UI itself is on localhost behind a reverse proxy. Set
  `SADBOX_FORWARD_HOST=localhost` to keep forwards on this machine only. A
  forward is one of two kinds:
  - **🔒 sign-in** (the default): HTTP, for a browser signed in to sadbox
    only. Open it from its link on the detail view: the UI hands your browser
    a one-time ticket, which the forward trades for a cookie good for that
    port alone, ending when you sign out of sadbox (or the password changes).
    A page loaded without one is sent to the UI to get it (signing in first if
    need be); other requests get 401, WebSockets included. sadbox's own
    cookies are removed from every request before it reaches the app, and the
    app cannot set them. The path `/__sadbox/auth` is sadbox's, not the app's.
  - **🔓 anyone**: raw TCP for anyone who can reach the host — for a database
    or another non-HTTP server, or an API that another forward's browser code
    calls (a `fetch` from one port to another sends no cookies). Click the
    lock on a forward to switch it.
  Either way the port is **plain HTTP/TCP**: a forward has no certificate of
  its own, so its link says `http://…` even when the UI is on `https://…`
  (`SADBOX_FORWARD_SCHEME`). A browser on an https UI is allowed to follow that
  as a top-level navigation, but nothing on the https page can `fetch` it
  (mixed content), and a client with HSTS or "always use HTTPS" upgrades it and
  fails. For TLS to an HTTP app, use a **named route** — it has a hostname of
  its own and the wildcard certificate already covers it. A forward can be put
  behind TLS too, at the price of one Caddy block per port
  ([`packaging/caddy/Caddyfile.example`](packaging/caddy/Caddyfile.example),
  Option C).
- **Project links** (VM to VM): VMs cannot reach each other or the host, so
  one project calling another — a UI's server-side code calling an API in
  another VM — needs a link. On the calling project's detail view, under
  **Access → Links**, pick the target project and **one port**. From
  inside the calling VM the target is then
  `http://<target-name>.sadbox.internal:<port>/…`; for example, a UI project
  linked to `api` on 3000 uses `API_URL=http://api.sadbox.internal:3000`.
  - The request goes through the calling VM's proxy, which checks for a link
    naming exactly that project and port, then carries the connection into the
    target VM (as a port forward does) onto its own loopback (as a port forward
    does). The host's network and the host's own ports are never involved, and
    the target needs no port forward.
  - The target app sees an ordinary local caller (`Host: localhost:<port>`,
    with the name used in `X-Forwarded-Host`), so it can listen on
    `127.0.0.1`.
  - Anything else is refused with 403: another port, another project, the
    reverse direction (a link is one-way), or a caller with no link. Every
    attempt, allowed or refused, appears in the caller's live network log.
  - Links are listed on both projects (**Can be reached from** on the target),
    can be removed from either end, and are deleted with either project.
  - It works for clients that use the proxy (`HTTP_PROXY`): curl, Bun and
    Node `fetch`, axios, Vite's dev-server proxy, Next.js server code.
    `https://` and other `CONNECT` clients get a raw tunnel to that one port.
    Clients that ignore the proxy — database drivers, raw TCP — cannot use a
    link.
  - If the UI's **browser** code calls the API, the request comes from your
    browser on the host, not from the VM: give the API a port forward open
    to anyone and point the UI at that (e.g. `http://localhost:3000`). No
    link needed.

### Sign-in and sessions

- **Sign-in**: the UI and API require a password (one user). A session is an
  HttpOnly, `SameSite=Strict` cookie, valid 30 days; only the login page and
  static scripts are served without one, and that includes the terminal
  WebSocket, the editor and the file API. Requests carrying another site's
  `Origin` are refused outright, so a web page you happen to visit cannot drive
  a sadbox on your localhost. `sadbox passwd` changes the password and signs
  every browser out; repeated wrong passwords are throttled. `SADBOX_PASSWORD`
  sets the password from the environment instead; `SADBOX_AUTH=off` disables
  sign-in (only sensible when something in front authenticates every request).

## API

| Method | Path | |
|---|---|---|
| GET/POST | `/api/projects` | list (with live VM state and each VM's current `branch`) / create (`{name, sourcePath?, apps?, optionalApps?, secretIds?: vault item ids, git?: {remote, token?}}` — omit `sourcePath` to clone `git.remote` in the VM) |
| GET | `/api/projects/:id/details` | full detail: resources, tmux, git, folder, optional apps (installed + versions) |
| GET | `/api/projects/:id/resources` | light, frequently-polled CPU/memory/disk snapshot for the detail view's live graph |
| GET | `/api/projects/:id/resources/history?range=3m` | sampled history for the graph (`15m`, `1h`, `12h`; downsampled) |
| GET | `/api/projects/:id/events?after=` | the project's event log, oldest first — the create form's progress; `log.*` entries are raw command output (credentials redacted) for the **Logs** tab |
| DELETE | `/api/projects/:id` | destroy VM |
| POST | `/api/projects/:id/start`, `…/stop`, `…/restart` | boot a stopped VM / shut a running one down / stop and boot it again (its disk is kept) |
| POST | `/api/projects/:id/sync` | sync-back (`{force?: bool}` overwrites files changed in the folder) |
| GET | `/api/projects/:id/term/links` | links currently on the project's terminal (wrapped URLs re-joined) |
| GET | `/api/projects/:id/sessions` | the conversations in this project's history store (`{sessions, projectName, storeKey, legacy}`), newest first; read-only and works while the VM is stopped |
| POST | `/api/projects/:id/sessions/open` | `{tool, sessionId}` — start the VM if stopped, then resume that conversation in a tmux window (refused unless the id is in this project's store) |
| DELETE | `/api/projects/:id/sessions/:tool/:sessionId` | delete one saved conversation from this project's store (transcript, Claude's rewind history, or the opencode rows); only an id the index lists |
| POST | `/api/projects/:id/rebuild` | destroy + recreate the VM from the project's original source (keeps vault access, net rules, agent history) |
| GET | `/api/apps` | optional apps a VM can be given (`{apps}` — Blender, Docker) |
| POST/DELETE | `/api/projects/:id/apps`, `…/apps/:appId` | install an optional app into the running VM (`{id}`) / remove it |
| POST | `/api/projects/:id/apps/:appId/update` | upgrade an installed optional app to the newest package in the VM's Debian release (and restart its daemon) |
| POST | `/api/projects/:id/push` | copy the folder's changed files into the VM, never env files (`{force?: bool}` overwrites uncommitted work in the VM) |
| GET | `/api/projects/:id/net/requests?before=&limit=` | stored request log, paged back from a timestamp (without `before`: the live view's recent requests + pending approvals) |
| GET | `/api/projects/:id/net/hosts?since=` | requests per host since a timestamp (default 24 h) |
| GET | `/api/projects/:id/sync/status` | count of uncommitted files in the VM |
| PUT | `/api/projects/:id/memory` | `{memoryMB}` — change this VM's memory; a running VM is restarted to take it (disk kept) |
| PUT | `/api/projects/:id/cpus` | `{cpus}` — change this VM's vCPUs; a running VM is restarted to take it (disk kept) |
| PUT/DELETE | `/api/projects/:id/sync-folder` | connect (`{path}`) / disconnect a local folder — for a project cloned from a git URL, or an empty one whose workdir is a repository |
| PUT | `/api/projects/:id/git-remote` | add or change the workdir's `origin` (`{remote, token?}`); a token becomes a vault item, never enters the VM |
| POST | `/api/projects/:id/git-init` | make an empty project's workdir a git repository (`git init` on `main`; nothing is committed) |
| GET | `/api/projects/:id/backups` | the workdir copies kept on this machine (`{dir, backups: [{file, path, bytes, at}]}`), newest first |
| POST | `/api/projects/:id/backups/:file/restore` | write one of them back over the VM's workdir (files it does not hold are left alone; the work in the VM is copied out first) |
| GET/PUT | `/api/projects/:id/vault` | the items a project may use, with the placeholder its VM holds for each / set them (`{itemIds}`) |
| GET/POST | `/api/vault` | list items (no secret values) / create (`{name, value, kind?: "secret"\|"variable", type?: "string"\|"number"\|"json", mode?: "proxy"\|"fetch", inEnv?, askOnFetch?, swapUrl?, swapBody?, bindings?, projectIds?}`) |
| GET/PATCH/DELETE | `/api/vault/:id` | one item / change it (an empty `value` keeps the old one) / delete it |
| GET | `/api/vault/:id/value` | reveal the value (the eye icon; logged) |
| PUT | `/api/vault/:id/projects` | `{projectIds}` — the projects that may use the item |
| POST/DELETE | `/api/vault/:id/bindings`, `/api/vault/:id/bindings/:bid` | add (`{host, path?, method?, header?, expiresAt?}`) / remove a host a proxy item may be sent to |
| DELETE | `/api/vault/:id/grants/:projectId` | take back a project's "fetch without asking" |
| GET | `/api/agents` | `{logins, history, liveKeys}` — the logins sadbox keeps (never their values) and stored history per project (`liveKeys` are the store keys a live project has mounted) |
| POST | `/api/agents/apply`, `/api/agents/claude/refresh` | copy the logins into every running VM now / refresh the Claude login now |
| DELETE | `/api/agents/logins/:tool/:provider`, `/api/agents/history/:key` | forget a login / delete a stored history by its key (refused while a live project has it mounted) |
| GET | `/api/history` | stored agent history per project (each item's `key`, `projectId`, `name`, `legacy`) |
| GET | `/api/system/status` | whether the VM backend is ready (Apple's `container` service on a Mac; KVM, Cloud Hypervisor and its kernel on Linux), and why not |
| PUT | `/api/projects/:id/network` | `{cutoff: true\|false}` — cut the VM off from every network, or let it out again |
| PATCH | `/api/projects/:id/net/rules/:rid` | `{scope: "global"\|"project"}` — move a rule between this project and all projects (a `source: "vault"` allow, id `vault-…`, is read-only: 409) |
| GET/PUT | `/api/settings` | default VM resources (CPUs, memory, disk) for new projects, the base-image tool pins, `restoreWorkspace` (recreate the tmux layout on start) and `resumeAgents` (run each pane's resume command) |
| GET | `/api/toolchain` | agents/tools + versions baked into the base image (`?refresh=1` to re-probe) |
| GET | `/api/tools/latest` | latest releases of the updatable agent tools (cached; `?refresh=1` to re-check) |
| POST | `/api/projects/:id/tools/:key/update` | update Claude Code, omp, opencode or Bun inside the VM (`{version}` installs a pin instead of latest) |
| POST | `/api/base-image/build` | build the base image now with the saved version pins |
| GET | `/api/fs/dirs?path=` | folder picker (lists subdirs, flags git repos) |
| WS | `/projects/:id/term?cols&rows` | terminal (binary = bytes, text = JSON control) |
| GET | `/api/projects/:id/net/stream` | SSE live feed: snapshot + request/pending/resolved events |
| GET | `/api/projects/:id/net/requests` | recent requests + pending approvals (non-SSE) |
| POST | `/api/projects/:id/net/approvals/:aid` | resolve a held request (`{action, duration}`) |
| GET/POST | `/api/projects/:id/net/rules`, DELETE `…/:rid` | per-project allow/block rules |
| GET/POST | `/api/projects/:id/net/headers`, DELETE `…/:hid` | per-project header rewrites |
| GET/POST | `/api/projects/:id/files?path=` | list a workdir folder / create a folder (`{path}`) |
| GET | `/api/projects/:id/files/status` | git state per path (`new`/`modified`/`deleted`/`renamed`/`conflict`/`ignored`) behind the editor tree's colours, which files are staged (`all`/`some`), and the branch, its upstream and ahead/behind counts |
| GET | `/api/projects/:id/file/head?path=` | the file as last committed (what the editor's changed-line marks are measured against) and as staged |
| POST | `/api/projects/:id/files/stage` | `{paths: [...] \| "all", on}` — stage or unstage whole files/folders |
| POST | `/api/projects/:id/files/commit` | `{message, amend?}` — commit what is staged, in the VM (`amend`: rewrite the last commit) |
| GET | `/api/projects/:id/files/commit` | the last commit's short sha and message |
| GET | `/api/projects/:id/files/branch` | the VM's current branch and the ones it could switch to |
| POST | `/api/projects/:id/files/branch` | `{name, create?}` — switch the VM to a branch, or create one |
| POST | `/api/projects/:id/files/discard` | `{paths: [...] \| "all"}` — throw away uncommitted changes (new files are deleted) |
| GET | `/api/projects/:id/files/stash` | the VM's stashes |
| POST | `/api/projects/:id/files/stash` | `{action: "push" \| "pop" \| "drop", index?, message?}` |
| POST | `/api/projects/:id/files/push` | `{force?}` — push the VM's branch to its `origin` (`force`: `--force-with-lease`) |
| PUT | `/api/projects/:id/file/index` | `{path, content, expect?}` — set what is staged for the file (`content: null` = nothing staged); the workdir file is untouched |
| GET | `/api/projects/:id/files/index` | every non-ignored file (editor quick-open) |
| POST | `/api/projects/:id/files/rename` | rename or move (`{from, to}`) |
| GET/PUT/DELETE | `/api/projects/:id/file?path=` | read / save (`{path, content, baseHash, force?}` — 409 if it changed in the VM) / delete |
| GET/POST | `/api/projects/:id/links`, DELETE `…/:lid` | project links: `{outgoing, incoming}` / allow this VM to reach another project's port (`{to, port}`, `to` = id or name) / remove (from either end) |
| GET/POST | `/api/projects/:id/forwards`, PATCH/DELETE `…/:fid` | port forwards (`{hostPort, guestPort, access}`) — host port → VM port; `access` is `signin` (default) or `open`, and PATCH `{access}` switches it |
| GET | `/forwards/:fid/open?next=/path` | open a forward in the browser: a sign-in forward gets a one-time ticket at its own address |
| GET/POST | `/api/projects/:id/routes`, PATCH/DELETE `…/:rid` | named routes (`{name, guestPort, access}`) — `<name>.<SADBOX_ROUTE_DOMAIN>` → VM port; `access` is `signin` (default) or `open`, and PATCH `{access}` switches it |
| GET | `/routes/:rid/open?next=/path` | open a named route in the browser: a sign-in route gets a one-time ticket at its own host |
| GET/POST | `/api/net/rules`, DELETE `/api/net/rules/:id` | global allow/block rules |
| GET/POST | `/api/net/headers`, DELETE `/api/net/headers/:id` | global header rewrites |
| GET | `/api/net/pending` | `{projectId: count}` pending approvals (nav badges) |
| GET | `/api/net/ca` | download the proxy CA (`.crt`) |
| POST | `/api/auth/login`, `/api/auth/logout` | sign in (`{password}` → session cookie) / sign out |
| GET | `/api/auth/status` | `{enabled, signedIn}` |

Every endpoint except `/api/auth/login` and `/api/auth/status` needs the session
cookie (`401` otherwise). Inside a VM, `http://vault.sadbox.internal/v1/` and
`/v1/NAME` are answered by the proxy (see Vaults), never by this API.

## Deploying

Where the supervisor can run, and whether it can make project VMs there:

| Where | Project microVMs? |
|---|---|
| **Mac, native** (`sadbox serve`, under launchd for boot) | ✅ Apple `container` on Apple silicon; `vfkit` (Virtualization.framework) on Intel |
| **Linux with KVM, native** (`sadbox serve`, or `sadbox service install`) | ✅ Cloud Hypervisor; VMs keep running across supervisor restarts |
| **Linux with KVM, docker compose** ([above](#linux-with-docker-compose)) | ✅ Cloud Hypervisor, its processes in the container; VMs stop with it |
| **Kubernetes (EKS) with KVM nodes** | ✅ Cloud Hypervisor in the pod; one replica, VMs stop with it — see [Kubernetes (EKS)](#kubernetes-eks) |
| **Mac, in Docker/`container`** | ❌ web UI loads, but project create fails: no path to Virtualization.framework |

### Linux: run at boot (systemd)

```sh
sadbox service install            # writes ~/.config/systemd/user/sadbox.service, enables and starts it
sudo loginctl enable-linger $USER # so it starts at boot, before you log in
journalctl --user -u sadbox -f    # its log
sadbox service uninstall
```

The unit runs the same `sadbox` you installed it with, carrying your current
`SADBOX_*` settings and `PATH`, but not `SADBOX_PASSWORD` (a unit file is
readable by anyone; the service uses the stored password from `sadbox passwd`).
It stops only the supervisor (`KillMode=process`): the VMs keep running across a
restart or an upgrade, and the supervisor finds them again.

### macOS: run at boot (launchd)

`sadbox serve` runs in the foreground; a LaunchAgent is what keeps it in the
background — it starts at login, restarts it if it exits, and writes its output
to a log. These are the steps for an **Intel Mac** (the default `vz` backend);
the Apple silicon differences are at the end.

First make sure sadbox works from a terminal:

```sh
sadbox setup
sadbox doctor                 # everything ✓, including "VM disk built"
command -v sadbox             # the absolute path the job will run
```

On an Intel Mac, Docker must be running: the `vz` backend uses it to build the
guest kernel and project disks, and to rebuild the base image when its recipe
changes. If you use **colima** instead of Docker Desktop, have it start at login
too, or the first project create or rebuild after a reboot will fail while
Docker is down:

```sh
brew services start colima
```

Write `~/Library/LaunchAgents/dev.sadbox.supervisor.plist`, replacing
`/Users/YOU` with your home directory (launchd does not expand `~`), and the
binary path with the one `command -v sadbox` printed:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.sadbox.supervisor</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/YOU/.local/bin/sadbox</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>SADBOX_HOST</key>
    <string>127.0.0.1</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/YOU/Library/Logs/sadbox.log</string>
  <key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/sadbox.log</string>
</dict>
</plist>
```

Load it and watch the log:

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.sadbox.supervisor.plist
launchctl kickstart -k gui/$(id -u)/dev.sadbox.supervisor   # start (or restart) now
tail -f ~/Library/Logs/sadbox.log
```

Open <http://localhost:7070>. On the first run the generated sign-in password
is in that log and in `~/.sadbox/initial-password`; change it with
`sadbox passwd`. From then on the job keeps sadbox running across logins and
restarts it if it exits.

To check it, restart it after updating the binary, stop it, or remove it:

```sh
launchctl print gui/$(id -u)/dev.sadbox.supervisor | head -20   # status
launchctl kickstart -k gui/$(id -u)/dev.sadbox.supervisor        # restart (after an update)
launchctl bootout gui/$(id -u)/dev.sadbox.supervisor             # stop (running VMs keep running)
rm ~/Library/LaunchAgents/dev.sadbox.supervisor.plist            # remove for good
```

The commands are long enough to deserve aliases. Put these in `~/.zshrc`, then
`source ~/.zshrc` (or open a new terminal):

```sh
# launchd supervisor: start / stop / restart / status / logs
alias sadbox-start='launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.sadbox.supervisor.plist 2>/dev/null || launchctl kickstart -k gui/$(id -u)/dev.sadbox.supervisor'
alias sadbox-stop='launchctl bootout gui/$(id -u)/dev.sadbox.supervisor 2>/dev/null || true'
alias sadbox-restart='launchctl kickstart -k gui/$(id -u)/dev.sadbox.supervisor 2>/dev/null || launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.sadbox.supervisor.plist'
alias sadbox-status='launchctl print gui/$(id -u)/dev.sadbox.supervisor | head -20'
alias sadbox-logs='tail -f ~/Library/Logs/sadbox.log'
```

`sadbox-start` also works when the job is already loaded (it restarts it), and
`sadbox-restart` starts it when it was stopped. Stopping or restarting the
supervisor leaves running VMs alone — only the UI, egress proxy, approvals and
port forwards go down.

- Keep the `PATH` line: a LaunchAgent does not inherit your shell's environment,
  and `docker`, `colima`, `vfkit` and `openssl` are looked up on it. On an Intel
  Mac Homebrew is in `/usr/local/bin`; `/opt/homebrew/bin` only matters if this
  Mac also runs an Apple silicon setup.
- Keep `SADBOX_HOST` at `127.0.0.1` when anything proxies to this Mac over
  IPv4 — Caddy (native or in Docker/colima), another reverse proxy. Bun binds
  `localhost` to **`::1` only** on macOS, so a proxy dialling
  `127.0.0.1:7070` gets `connection refused`; `SADBOX_HOST=127.0.0.1` makes
  sadbox listen on IPv4 (and `http://localhost:7070` still works).
- Do not put `SADBOX_PASSWORD` in the plist (it is world-readable). The job uses
  the stored password (`sadbox passwd`).
- For a **beta**, put the beta binary in `ProgramArguments` and add its state
  dir to `EnvironmentVariables` — otherwise the job falls back to `~/.sadbox`,
  the stable install's state:
  `<key>SADBOX_DATA</key><string>/Users/YOU/.sadbox-beta</string>`. Add
  `<key>SADBOX_DRIVER</key><string>vz</string>` too if you want it explicit, and
  `SADBOX_PORT` if the stable and beta supervisors run at the same time.
- On Apple silicon running macOS 15, add
  `<key>SADBOX_DRIVER</key><string>vz</string>` to `EnvironmentVariables`.
  Intel Macs do not need it (vz is their default).
- Any other `SADBOX_*` setting goes in the same `EnvironmentVariables`
  dictionary. After editing the plist, reload the job with `launchctl bootout`
  + `launchctl bootstrap` — `kickstart -k` restarts the process, but with the
  old environment. Check it took with
  `launchctl print gui/$(id -u)/dev.sadbox.supervisor | grep SADBOX`.
  Running `sadbox serve` in the foreground instead? Export the variable in
  that shell before starting. If the job came from `brew services`, the same
  dictionary is in `~/Library/LaunchAgents/homebrew.mxcl.sadbox.plist`.
- This runs at login. To run before anyone logs in, install the same file as a
  LaunchDaemon in `/Library/LaunchDaemons` (owned by root, with a `UserName`
  key); it is not needed for a normal desktop Mac.
- With the Homebrew formula, `brew services` writes this job for you (see
  [Option 1](#option-1--homebrew-macos)).

### The container image

`Dockerfile` builds the supervisor image for Linux hosts with KVM: the compiled
binary on Debian, with Cloud Hypervisor, its kernel, virtiofsd and the docker
CLI. Each release publishes it to GHCR as **`ghcr.io/<owner>/sadbox:<tag>`** —
a multi-arch manifest over `linux/amd64` and `linux/arm64`, built from the
tagged commit by [`.github/workflows/image.yml`](.github/workflows/image.yml).
Use that tag from compose or the EKS manifests; `scripts/push-ecr.sh` remains
for a private ECR (defaults to `linux/arm64`):

```sh
AWS_REGION=ap-southeast-1 AWS_ACCOUNT_ID=1234... ./scripts/push-ecr.sh vX.Y.Z
```

On a Mac, run sadbox natively instead: a container there cannot reach
Virtualization.framework, and Apple silicon has no nested virtualization
(`docs/research/02`, `docs/research/09`).

### Kubernetes (EKS)

One sadbox instance is **one pod**: the supervisor and every project's Cloud
Hypervisor process live in it. Manifests and a runbook are in
[`packaging/eks/`](packaging/eks/README.md); the short version:

```sh
cd packaging/eks
IMAGE=ghcr.io/<you>/sadbox:vX.Y.Z SADBOX_HOST=sadbox.example.com \
SADBOX_PASSWORD='…' BASE_DISK_ARTIFACT=ghcr.io/<you>/sadbox-base:vX.Y.Z-amd64 \
./install.sh install
```

The same objects can be installed from the Helm chart in
[`packaging/eks/chart`](packaging/eks/chart). The runbook covers the two-phase
first install (the disk Job needs the `ReadWriteOnce` volume to itself), an
existing volume or Secret, and rendering the chart for Argo CD/Flux. It also
covers the EKS prerequisites: a nested-virt managed node group, the EBS CSI
driver with a `gp3` StorageClass, and an AWS Load Balancer Controller values
overlay.

The node pool must expose `/dev/kvm` — nested virtualization on C8i/M8i/R8i, or
a `.metal` node. Fargate, Graviton virtual instances and EKS Auto Mode have no
KVM. The pod needs a KVM device plugin (or `MODE=privileged`), a prebuilt base
disk (there is no Docker in the pod, so it never builds one), and a
`ReadWriteOnce` volume for `/data`. Each release publishes that disk as an
artifact, `ghcr.io/<owner>/sadbox-base:vX.Y.Z-amd64`, built from the tagged
commit by `.github/workflows/base-disk.yml`; the `-amd64` suffix is there
because a disk belongs to one architecture. Named routes
(`<name>.<SADBOX_ROUTE_DOMAIN>`) go through a wildcard Ingress; port forwards are
still reachable at `podIP:port` inside the cluster but have no outside story on
Kubernetes.

Behaviour worth knowing: `replicas` is 1 by design (SQLite and the VMs belong to
the pod), a rollout or node drain stops the VMs (their disks are kept), and
`SADBOX_STOP_VMS_ON_EXIT=1` makes SIGTERM power each guest off and sync its disk
before the pod goes, within the 180 s grace period. Phase 0 (proving KVM and
measuring the volume) is [`spikes/i-eks/`](spikes/i-eks/README.md); the design
and its gaps are in [`docs/research/20-eks.md`](docs/research/20-eks.md).

### Serving to the LAN behind Caddy (Mac mini home server)

sadbox speaks plain HTTP on **`127.0.0.1:7070`** — set `SADBOX_HOST=127.0.0.1`
(the launchd section does), because Bun's `localhost` binds `::1` only on
macOS, which an IPv4 reverse proxy cannot reach. The right shape is: run sadbox
natively, leave it on loopback, and let the Caddy already on your Mac mini be
the only network-facing piece — it terminates TLS and reverse-proxies to
`127.0.0.1:7070`. sadbox's own sign-in still applies behind it; Caddy's
`basic_auth` is an optional second layer. A ready-to-adapt block is in
[`packaging/caddy/Caddyfile.example`](packaging/caddy/Caddyfile.example).

If Caddy runs in a **container** (Docker Desktop or colima) instead of natively,
`127.0.0.1` in `reverse_proxy` is Caddy's own loopback, not the Mac. On Docker
Desktop use `host.docker.internal:7070`. With **colima** that name resolves to
the host address (usually `192.168.5.2`), which maps to the Mac's **IPv4**
loopback — so sadbox must listen on `127.0.0.1`, not `::1`. If the name does not
resolve inside the container, pin it in the Caddy service:

```yaml
extra_hosts:
  - "host.docker.internal:192.168.5.2"
```

Keep the other upstreams (`dockge:5001`, …) as container names.

If you already terminate a **wildcard** cert (e.g. Cloudflare DNS challenge),
route sadbox by host inside that block so it reuses the real, browser-trusted
cert — then `wss://` (terminal) and SSE work with no client cert-trust steps:

```caddy
*.internal.example.com {
    tls {
        dns cloudflare {env.CLOUDFLARE_API_TOKEN}
    }

    @sadbox host sadbox.internal.example.com
    handle @sadbox {
        basic_auth {                 # optional — sadbox has its own sign-in
            admin $2a$14$…           # caddy hash-password
        }
        reverse_proxy 127.0.0.1:7070 {
            flush_interval -1        # stream the SSE network feed unbuffered
        }
    }
    # …your other per-host handle blocks…
}
```

(For a standalone hostname without a wildcard, give the block its own `tls`
directive — real certs, or `tls internal` plus `caddy trust` on each client.)

**Named routes** need a wildcard of their own. With
`SADBOX_ROUTE_DOMAIN=sadbox.internal.example.com`, `sample.sadbox.internal.example.com`
is a *second-level* wildcard, which a `*.internal.example.com` certificate does
not cover. Add a block (Caddy gets the wildcard through the same DNS challenge):

```caddy
*.sadbox.internal.example.com {
    tls {
        dns cloudflare {env.CLOUDFLARE_API_TOKEN}
    }
    reverse_proxy 127.0.0.1:7072 {   # Docker/colima: host.docker.internal:7072
        flush_interval -1        # keep an app's SSE/streaming responses unbuffered
    }
}
```

If your existing one-level `*.internal.example.com` wildcard is **dedicated to
sadbox**, you can instead set `SADBOX_ROUTE_DOMAIN=internal.example.com`: routes
are then `sample.internal.example.com`, and the `sadbox.internal.example.com`
host stays the UI. Do not do that on a wildcard shared with other services,
because sadbox's route listener would receive their hostnames too. Either way,
names are first-label DNS names and `sadbox` is reserved so a route can never
shadow the UI.

The `dns cloudflare` challenge needs a Caddy built with
[`caddy-dns/cloudflare`](https://github.com/caddy-dns/cloudflare): the official
`caddy` Docker image and Homebrew's `caddy` do not include it. Build one with
`xcaddy build --with github.com/caddy-dns/cloudflare`. The `zone_id` option
some examples show is not supported; the API token's scope picks the zone.

Notes:
- **WebSocket** (the browser terminal) is upgraded automatically by Caddy v2 —
  no extra config. The terminal picks `wss://` on an HTTPS page, so it works
  through TLS. `flush_interval -1` is what keeps the live **network feed** (SSE)
  streaming instead of buffering.
- **Dropped connections recover themselves.** The terminal reconnects with a
  backoff (and stops only when the VM is stopped), the detail view keeps its
  last reading while a failed poll is retried, and the SSE network feed
  reconnects by itself. sadbox's own idle timeout is 255 s and pings keep the
  WebSocket alive; if terminals still drop after a fixed number of seconds,
  look for a read/write timeout in the proxy in front. Separately, the
  supervisor pings each running VM every 15 s and re-establishes a dropped
  guest-agent connection (restarting the agent inside the VM on the macOS
  backend) without stopping or starting the VM; the detail page's
  **Connection** row shows connected, reconnecting or disconnected, and hides
  stale tmux/terminal readings while it recovers.
- **Its own favicon.** Every page links `/favicon.svg` and `/favicon.ico`
  (plus an Apple touch icon), so a subdomain behind Caddy shows the sadbox mark
  instead of falling back to the primary domain's icon. No Caddy rule is needed.
- **Keep sadbox on loopback.** Since Caddy is on (or can reach) this host you
  don't need `SADBOX_HOST=0.0.0.0`; `127.0.0.1` means the only way in is through
  Caddy (and so over TLS — the sign-in password should never cross the network
  in plain HTTP). Set `SADBOX_HOST` to another address only if Caddy runs on a
  different machine.
- **A service on the Mac mini itself** (Forgejo/Gitea, a registry) is "this
  machine" to a VM. Add an allow rule naming its **exact** hostname in
  **Settings → Network allow / deny list**; `*` and wildcard rules do not open
  this machine, and loopback or sadbox's own ports stay closed.
- **A 502 from Caddy** means it reached the Mac but sadbox is not listening on
  the address it dialled: `lsof -nP -iTCP:7070 -sTCP:LISTEN` should show
  `127.0.0.1:7070` (not `[::1]`), and
  `curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7070/` should
  print `200`. If Caddy exits instead of starting, run
  `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`; an empty
  `CLOUDFLARE_API_TOKEN` fails at config load with
  `API token '' appears invalid`.
- **Only route 7070 and (for named routes) 7072.** Port 7071 is the egress proxy
  for older VMs that still sit on a network (new ones use a private socket
  instead); it refuses any client that is not a project VM and must not be
  proxied. A port forward listens on its own host port and speaks plain HTTP;
  to serve one over TLS, give it a block of its own
  ([`packaging/caddy/Caddyfile.example`](packaging/caddy/Caddyfile.example),
  Option C).
- Use a **dedicated hostname** (or the root), not a subpath — sadbox serves its
  assets and API from `/`. Named routes are the supported way to put apps on
  the same domain (each on its own hostname).
- Run it under **launchd** so it survives reboots (or `brew services` once the
  formula is in use; on Linux, `sadbox service install`); Caddy keeps proxying
  to the same localhost port.

## Known limitations (v0)

- The web UI speaks plain HTTP. It is password-protected, but to reach it from
  other machines put a TLS reverse proxy in front (see the Caddy setup under
  [Deploying](#deploying)) rather than exposing `SADBOX_HOST=0.0.0.0` directly,
  or the password and session cookie cross the network unencrypted.
- **Forwarded ports are plain HTTP**: a sign-in forward's cookie crosses the
  network unencrypted when it is opened from another machine, and a forward
  opened to anyone is raw TCP that anyone who can reach this machine can use.
  Named routes avoid this for HTTP apps by going through Caddy's TLS, but they
  need `SADBOX_ROUTE_DOMAIN` and a wildcard DNS record/certificate; they are
  HTTP/WebSockets only, and a path form is not supported. A forward can be
  fronted by TLS instead — one Caddy block per port, with
  `SADBOX_FORWARD_HOST=127.0.0.1` and `SADBOX_FORWARD_SCHEME=auto` (Caddyfile
  example, Option C).
- Platforms: Apple silicon Macs on macOS 26+, Intel Macs (built, see
  [Supported platforms](#supported-platforms)), and Linux with KVM. On Linux:
  - Creating a project copies the image's disk (about 2 GB), which takes a few seconds on ext4.
    btrfs or xfs clone it instantly.
  - The disk size in Settings caps the whole VM, not only its workdir.
  - Agent history is mounted from the host only with virtiofsd 1.11+ (or as
    uid 1000); otherwise it stays on the VM's disk until a rebuild copies it
    into the project's store, and a new VM starts without it.
  - Under docker compose, the VMs stop when the container does.
  - The new-project form reads tool versions from the Docker image, so keep it.
  - arm64 hosts are untested.
- **Windows (beta)**: Windows 11 x64 only, through WSL 2. Windows 10 and
  Windows on ARM64 have no nested KVM. WSL sleep/hibernate or `wsl --shutdown`
  restarts the distro: project disks persist, but running agents and terminals
  stop, and the supervisor must be started again. Keep `SADBOX_DATA` on the
  distro's ext4 (not `/mnt/c`). UNC paths are not mounted by WSL and are
  refused. A Windows launcher (`sadbox-windows-x64.exe`) is in the release
  assets, but there is no one-click installer or dedicated distro image yet:
  install inside WSL with `install.sh`. Full guide:
  [`docs/windows-wsl2.md`](docs/windows-wsl2.md).
- A change to an item still written to the env file reaches new shells/panes
  only — proxy items take effect on the next request, fetch items on the next
  read.
- Proxy items protect the **value**, not its use: the agent can still call the
  bound hosts with it, so prefer narrow bindings and least-privilege tokens.
  Response redaction covers string values of 8+ characters in textual bodies;
  a value echoed back encoded some other way (base64, split up) is not caught.
  Token-creation APIs other than Claude's login hand the VM real tokens.
  Bindings belong to the item, so a binding added from one project's approval
  applies wherever that item is used.
- A fetched value is in the VM once read — that is the point — so give fetch
  mode only to what a program must have locally, and leave secrets asking.
- Egress is HTTP(S) through the proxy; tools find it via `HTTP(S)_PROXY` (curl,
  git, bun, pip do; Node's built-in `fetch` does with `NODE_USE_ENV_PROXY=1`,
  which is set). A program that ignores those variables has no network at all.
  WebSockets *out of* a VM are **on by default from v0.8.0**: turn them off in
  **Settings → Features** if the host should not carry them. `SADBOX_WS_EGRESS=0`
  is a hard off, and `1` forces it on; either one overrides the UI. A project
  still needs a grant from its Network panel (expires, 1 h cap) and a `ws` rule
  per destination, and only `wss://` is accepted. The
  handshake is classified like HTTPS (rules, approvals, self/LAN), a
  proxy-injected secret is refused — put it in the VM with a fetch grant if the
  app must hold it — and frames are not inspected or redacted. Query values in a
  WebSocket URL are masked in the log (a fingerprint is kept). On a Mac, projects
  created before isolation stay on the NAT network until rebuilt. Proxy env + CA
  reach new shells only (same env-file semantics as env-file items).
- VMs must be started by sadbox. On a Mac, one started by hand with
  `container start` comes up without its proxy relay; sadbox restarts the relay
  within about half a minute while the supervisor is running.
- Claude Code auth: `/login` once in any VM (see Agent logins). A
  `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY`
  proxy item with the Anthropic preset still works instead. omp and opencode
  OAuth logins are per VM; a known provider's API key becomes a vault proxy
  item (placeholders in VMs), an unknown one is copied in readable.
- Agent history is keyed by project id: a store is only ever mounted into its
  own project's VM, and a new project of the same name starts fresh (the old
  store stays under its project, until deleted on the Agents page). Two VMs
  writing the same history at once is not possible, since an id is one
  project. A store from before this keying keeps its old name until that
  project's next Rebuild or Destroy moves it to the id.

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
[Deploying](#deploying), and do not treat approval prompts, vault placeholders or
network isolation as a substitute for your own review.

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
