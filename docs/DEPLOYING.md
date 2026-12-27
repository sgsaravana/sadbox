# Deploying sadbox

Running sadbox at boot, in containers, on Kubernetes/EKS and behind Caddy. See the [README](../README.md) for platform support and quick start.

Where the supervisor can run, and whether it can make project VMs there:

| Where | Project microVMs? |
|---|---|
| **Mac, native** (`sadbox serve`, under launchd for boot) | ✅ Apple `container` on Apple silicon; `vfkit` (Virtualization.framework) on Intel |
| **Linux with KVM, native** (`sadbox serve`, or `sadbox service install`) | ✅ Cloud Hypervisor; VMs keep running across supervisor restarts |
| **Linux with KVM, docker compose** ([above](INSTALL.md#linux-with-docker-compose)) | ✅ Cloud Hypervisor, its processes in the container; VMs stop with it |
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
- The vault master key lives in the login Keychain by default, so keep the Mac
  logged in with the Keychain unlocked. To use `~/.sadbox/master.key` instead,
  run `sadbox key export` first (it saves the Keychain key as a 0600 file and
  refuses to overwrite a different one), then add
  `<key>SADBOX_KEYCHAIN</key><string>0</string>` to the plist's
  `EnvironmentVariables` and reload the job with `launchctl bootout` +
  `launchctl bootstrap`. `sadbox key status` shows the active source and
  fingerprint; `sadbox doctor` prints one summary line.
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
  [Option 1](INSTALL.md#option-1--homebrew-macos)).

### The container image

`Dockerfile` builds the supervisor image for Linux hosts with KVM: the compiled
binary on Debian, with Cloud Hypervisor, its kernel, virtiofsd and the docker
CLI. Each release publishes it to GHCR as **`ghcr.io/<owner>/sadbox:<tag>`** —
a multi-arch manifest over `linux/amd64` and `linux/arm64`, built from the
tagged commit by [`.github/workflows/image.yml`](../.github/workflows/image.yml).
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
[`packaging/eks/`](../packaging/eks/README.md); the short version:

```sh
cd packaging/eks
IMAGE=ghcr.io/<you>/sadbox:vX.Y.Z SADBOX_HOST=sadbox.example.com \
SADBOX_PASSWORD='…' BASE_DISK_ARTIFACT=ghcr.io/<you>/sadbox-base:vX.Y.Z-amd64 \
./install.sh install
```

The same objects can be installed from the Helm chart in
[`packaging/eks/chart`](../packaging/eks/chart). The runbook covers the two-phase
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
measuring the volume) is [`spikes/i-eks/`](../spikes/i-eks/README.md); the design
and its gaps are in [`docs/research/20-eks.md`](research/20-eks.md).

### Serving to the LAN behind Caddy (Mac mini home server)

sadbox speaks plain HTTP on **`127.0.0.1:7070`** — set `SADBOX_HOST=127.0.0.1`
(the launchd section does), because Bun's `localhost` binds `::1` only on
macOS, which an IPv4 reverse proxy cannot reach. The right shape is: run sadbox
natively, leave it on loopback, and let the Caddy already on your Mac mini be
the only network-facing piece — it terminates TLS and reverse-proxies to
`127.0.0.1:7070`. sadbox's own sign-in still applies behind it; Caddy's
`basic_auth` is an optional second layer. A ready-to-adapt block is in
[`packaging/caddy/Caddyfile.example`](../packaging/caddy/Caddyfile.example).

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
  ([`packaging/caddy/Caddyfile.example`](../packaging/caddy/Caddyfile.example),
  Option C).
- Use a **dedicated hostname** (or the root), not a subpath — sadbox serves its
  assets and API from `/`. Named routes are the supported way to put apps on
  the same domain (each on its own hostname).
- Run it under **launchd** so it survives reboots (or `brew services` once the
  formula is in use; on Linux, `sadbox service install`); Caddy keeps proxying
  to the same localhost port.

