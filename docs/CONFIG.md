# Configuration, CLI and tuning

Sign-in setup, command-line reference, environment settings and performance tuning. See the [README](../README.md) for the quick start.

## Sign-in password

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

## CLI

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


## Performance and tuning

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
| `SADBOX_METRICS_TOKEN` | unset | Bearer token that enables the Prometheus `/metrics` endpoint; unset leaves it disabled (404) |
| `SADBOX_MASTER_KEY` | unset | Optional 32-byte master key (raw 32 bytes, 64 hex, or base64) instead of `master.key`; use a Secret/KMS-backed value |
| `SADBOX_MASTER_KEY_FILE` | unset | Optional path to the master key file when not using `SADBOX_MASTER_KEY` |
| `SADBOX_KEYCHAIN` | `1` on macOS, `0` elsewhere | Keep the master key (KEK) in the macOS login Keychain instead of the data-dir `master.key`; set `0` to force the keyfile. An existing keyfile is imported into Keychain and removed on first use. Use `sadbox key status` / `migrate` / `export` to inspect or move the key safely |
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
| `SADBOX_BACKUP_KEEP` | `3` | Unpinned workdir checkpoints kept per project (pinned ones are always kept): a rebuild and a destroy copy the VM's workdir to `<data dir>/backups/projects/<project-id>/` first, and a stop copies it when something changed. `0` turns automatic copies off and disables manual checkpoints |
| `SADBOX_BACKUP_EVERY_MIN` | `60` | Also copy the workdir of each **running** project this often, when it changed since the last copy (0–1440; `0` turns it off) |
| `SADBOX_DB_BACKUP_HOURS` | `24` | Copy the supervisor's own SQLite database to `<data dir>/backups/db/` this often, and at boot (`0` turns it off) |
| `SADBOX_DB_BACKUP_KEEP` | `7` | Database copies kept (0–100; `0` turns the copy off) |
| `SADBOX_KVM_OVERLAY` | `raw` | Linux/KVM only: `qcow2` would keep each project's disk as an overlay on the image's (needs `qemu-img`). Not usable yet: Cloud Hypervisor v54 rejects a qcow2 with a backing file — see `docs/TODO.md` |


## Sign-in and sessions

- **Sign-in**: the UI and API require a password (one user). A session is an
  HttpOnly, `SameSite=Strict` cookie, valid 30 days; only the login page and
  static scripts are served without one, and that includes the terminal
  WebSocket, the editor and the file API. Requests carrying another site's
  `Origin` are refused outright, so a web page you happen to visit cannot drive
  a sadbox on your localhost. `sadbox passwd` changes the password and signs
  every browser out; repeated wrong passwords are throttled. `SADBOX_PASSWORD`
  sets the password from the environment instead; `SADBOX_AUTH=off` disables
  sign-in (only sensible when something in front authenticates every request).

