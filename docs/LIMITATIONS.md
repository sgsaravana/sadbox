# Known limitations

Detailed current limitations and caveats. See the [README](../README.md#known-limitations-v0) for the short version.

- The web UI speaks plain HTTP. It is password-protected, but to reach it from
  other machines put a TLS reverse proxy in front (see the Caddy setup under
  [Deploying](DEPLOYING.md)) rather than exposing `SADBOX_HOST=0.0.0.0` directly,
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
  [Supported platforms](../README.md#supported-platforms)), and Linux with KVM. On Linux:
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
  [`docs/windows-wsl2.md`](windows-wsl2.md).
- Vault env changes rewrite `~/.sadbox/env` and the managed placeholder block in
  `~/workdir/.env` live; the proxy env file is rewritten on start and route
  changes. New shells read them at start and interactive shells reload them at
  the next prompt; processes already running keep the environment they started
  with until restarted. Proxy items take effect on the next request, fetch
  items on the next read. A failed live rewrite marks the affected project
  access **pending** and logs the error; the next VM start rewrites the env
  file.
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
  created before isolation stay on the NAT network until rebuilt. Proxy env is
  rewritten on start/route change and reloaded at the next shell prompt;
  already-running processes keep their old proxy settings until restarted. The
  CA is installed at create/start.
- VMs must be started by sadbox. On a Mac, one started by hand with
  `container start` comes up without its proxy relay; sadbox restarts the relay
  within about half a minute while the supervisor is running.
- Claude Code auth: `/login` once in any VM (see Agent logins). A
  `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY`
  proxy item with the Anthropic preset still works instead. omp and opencode
  OAuth logins are per VM; a known provider's API key becomes a vault proxy
  item (placeholders in VMs), another recognised provider's key is copied in
  readable, and unrecognised provider entries are ignored.
- Agent history is keyed by project id: a store is only ever mounted into its
  own project's VM, and a new project of the same name starts fresh (the old
  store stays under its project, until deleted on the Agents page). Two VMs
  writing the same history at once is not possible, since an id is one
  project. A store from before this keying keeps its old name until that
  project's next Rebuild or Destroy moves it to the id.

