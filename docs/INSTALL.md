# Installation and first run

Full installation, upgrade, beta and first-run details. See the [README](../README.md) for the quick start.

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
  Supported since 0.5.0; see [Supported platforms](../README.md#supported-platforms)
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
- fast creates: put `SADBOX_DATA` on **btrfs or xfs** so each project's VM disk
  is a reflink clone instead of a ~2 GB copy. ext4 cannot reflink; `sadbox
  doctor` and `sadbox setup` report which mode the data dir uses. Docker
  compose volumes follow Docker's data-root filesystem (usually ext4); set
  `SADBOX_DATA_DIR` to a directory on btrfs/xfs to bind-mount it as `/data`.
- Cloud Hypervisor and its guest kernel are fetched by `sadbox setup` (pinned
  versions, into `~/.sadbox/kvm`)

On **Windows 11 x64 (WSL 2, beta)** — run everything below **inside WSL**, not
in PowerShell:

- Windows 11 x64 (Windows 10 and ARM64 are not supported)
- WSL 2 with nested virtualization: `[wsl2] nestedVirtualization=true` in
  `%UserProfile%\.wslconfig`, then `wsl --shutdown`
- `/dev/kvm` present in the distro (if not, see
  [`docs/windows-wsl2.md`](windows-wsl2.md#troubleshooting))
- Docker Engine + `docker buildx` inside the distro, `git`, `openssl`, `curl`
- ~10 GB free; more for projects
- Admin rights **once** to enable WSL/virtualization; after that, per-user

Full guide: [`docs/windows-wsl2.md`](windows-wsl2.md).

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
auto-start and troubleshooting: [`docs/windows-wsl2.md`](windows-wsl2.md).

Releasing and testing a pre-release (tag, assets, acceptance checklist, what to
capture): [`docs/windows-wsl2-beta.md`](windows-wsl2-beta.md).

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
[`packaging/homebrew/README.md`](../packaging/homebrew/README.md). If the tap is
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
  | SADBOX_VERSION=v0.9.10 SADBOX_BIN_DIR=/usr/local/bin sh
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
[`docs/windows-wsl2-beta.md`](windows-wsl2-beta.md).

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
- VM disks are reflink-cloned when `/data` is on btrfs or xfs; otherwise each
  create copies the ~2 GB image disk. `SADBOX_DATA_DIR=/mnt/btrfs/sadbox`
  binds a host directory instead of the named volume.
- By default the master key (KEK) is `/data/master.key` in the data volume. To
  keep it outside the volume as a Compose secret instead, create the key once
  and use the overlay for every command:
  ```sh
  mkdir -p .secrets && chmod 700 .secrets
  openssl rand -base64 32 > .secrets/sadbox_master_key
  chmod 600 .secrets/sadbox_master_key
  docker compose -f docker-compose.yml -f docker-compose.master-key.yml up -d
  ```
  `.secrets/` is gitignored. Keep that file: losing it makes existing vault
  items and agent logins unreadable. `SADBOX_MASTER_KEY_PATH` can point the
  overlay at a key stored elsewhere. **Upgrading an existing install?** If the
  data volume already has `/data/master.key`, copy it into the secret instead
  of generating a new key:
  ```sh
  docker compose run --rm -T sadbox cat /data/master.key > .secrets/sadbox_master_key
  chmod 600 .secrets/sadbox_master_key
  ```
  The supervisor refuses to start if `SADBOX_MASTER_KEY_FILE` differs from an
  existing `/data/master.key`, so a mismatch is caught instead of losing access.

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
   job — see [macOS: run at boot](DEPLOYING.md#macos-run-at-boot-launchd); on Linux,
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
- A stopped VM created before the base image shipped the root-owned Bun is
  repaired on start: sadbox streams `/usr/local/lib/sadbox/bun` out of the
  current base image with Docker and installs it in the VM as root, so the
  project starts without a rebuild. Docker must be running and the current
  base image must have been built (`sadbox update` / `sadbox setup`); when
  Docker is unavailable, rebuild the base image and then the project.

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
Mac; both are in [Deploying](DEPLOYING.md).

The first `sadbox serve` generates a sign-in password, prints it once, and
saves it in `~/.sadbox/initial-password` (see [Sign-in password](CONFIG.md#sign-in-password)
for details). Use it to sign in, or set your own with `sadbox passwd`. Then, in
the browser:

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
   logged in already (see [Agent logins](USAGE.md#agent-logins-and-history)). The first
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
listens on localhost only by default; see [Deploying](DEPLOYING.md) before
exposing it to other machines.

To update, see [Updating](#updating). To uninstall, remove the binary and
`~/.sadbox`.

