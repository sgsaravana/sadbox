import { join } from "path";
import { homedir } from "os";

export const VERSION = "0.9.10";

/** A number from the environment, kept inside `[lo, hi]` (default otherwise). */
const envInt = (name: string, fallback: number, lo: number, hi: number): number => {
  const n = Math.round(Number(process.env[name]));
  return Number.isFinite(n) && process.env[name] !== "" ? Math.max(lo, Math.min(hi, n)) : fallback;
};

export const config = {
  port: Number(process.env.SADBOX_PORT ?? 7070),
  // localhost by default (plain HTTP; front it with TLS before exposing it) —
  // SADBOX_HOST=0.0.0.0 listens on every interface
  host: process.env.SADBOX_HOST ?? "localhost",
  // sign-in for the UI/API: on unless SADBOX_AUTH=off (only sensible when
  // something in front already authenticates every request, WebSockets included)
  auth: process.env.SADBOX_AUTH === "off" ? "off" : "on",
  // when set, this is the password (instead of the one stored in the data dir)
  password: process.env.SADBOX_PASSWORD || undefined,
  // Bearer token for the Prometheus /metrics endpoint. Unset disables it.
  metricsToken: process.env.SADBOX_METRICS_TOKEN || undefined,
  // Optional key source instead of the data-dir master.key file: a Secret or
  // mounted key, so Kubernetes can keep the KEK out of the data volume.
  masterKey: process.env.SADBOX_MASTER_KEY || undefined,
  masterKeyFile: process.env.SADBOX_MASTER_KEY_FILE || undefined,
  // macOS keeps the KEK in the login Keychain by default; SADBOX_KEYCHAIN=0
  // forces the data-dir master.key file instead.
  keychain: process.env.SADBOX_KEYCHAIN === undefined
    ? process.platform === "darwin"
    : process.env.SADBOX_KEYCHAIN !== "0",
  // the egress proxy that every project VM routes its traffic through.
  proxyPort: Number(process.env.SADBOX_PROXY_PORT ?? 7071),
  // where the proxy binds on the host. All interfaces by default — a VM
  // network's gateway address only exists while a VM is up, so it cannot be
  // bound at start — and the proxy itself refuses any client that is not a
  // project VM. SADBOX_PROXY_HOST overrides.
  proxyHost: process.env.SADBOX_PROXY_HOST || undefined,
  // New project VMs get NO network interface ("none"): they cannot reach the
  // internet, this machine, the LAN or each other. The only way out is a private
  // socket to the egress proxy, which decides what may pass. Set
  // SADBOX_NETWORK=default for Apple's NAT network instead (direct internet,
  // rules not enforced).
  network: process.env.SADBOX_NETWORK ?? "none",
  // the proxy as a network-less VM sees it: a relay on the guest's own loopback,
  // fed by connections the host dials into guestCarrierSocket
  guestProxyPort: 7071,
  guestCarrierSocket: "/run/sadbox/proxy.sock",
  guestToolsDir: "/usr/local/lib/sadbox",
  // A-02: one persistent relay process per VM carries forwards, named routes
  // and links (the host sends the port, the guest dials it), instead of one
  // `exec` and one guest process per connection. It needs the guest agent to
  // carry the connection, so VMs without one keep the old `exec` bridge.
  // SADBOX_PERSISTENT_RELAY=0 forces the old path (the kill switch).
  persistentRelay: process.env.SADBOX_PERSISTENT_RELAY !== "0",
  // Idle host-dialled carriers the guest relay keeps. The host keeps the same
  // number; extra carriers (a previous supervisor's, after a restart) are
  // evicted oldest-first by the guest, so a dead host end cannot poison the
  // next program's request.
  guestRelayIdle: envInt("SADBOX_PROXY_CARRIERS", 8, 1, 64),
  guestBridgeSocket: "/run/sadbox/bridge.sock",
  guestBridgeMax: envInt("SADBOX_PERSISTENT_RELAY_MAX", 256, 8, 4096),
  // the Go guest agent baked into the macOS base image (A-01): the host talks
  // to it over a published unix socket instead of `container exec` per call
  guestAgentBin: "/usr/local/bin/sadbox-agent",
  guestAgentSocket: "/run/sadbox/agent.sock",
  // A-01: on since 0.7.0. The agent carries exec, stdin, byte capture, streams,
  // terminals and stats; an image without it (or one that will not start)
  // falls back to the CLI. SADBOX_FAST_EXEC=0 forces the CLI (the kill switch).
  fastExec: process.env.SADBOX_FAST_EXEC !== "0",
  guestBun: "/home/agent/.bun/bin/bun",
  // Root-owned copy of Bun for processes the host starts as root (the proxy
  // relay and inbound bridge). The agent's own ~/.bun/bin/bun is writable by
  // agent code, so a root process must never execute it.
  guestRelayBun: "/usr/local/lib/sadbox/bun",
  // where inbound port forwards (host port → VM port) listen. All interfaces by
  // default, so a forwarded app is reachable at <web UI's domain>:<port> from
  // wherever the UI is — including when the UI itself sits on localhost behind
  // a reverse proxy. Plain HTTP (no TLS); a forward is for a browser signed
  // in to sadbox unless it is opened to anyone (net/forwards.ts). Set
  // SADBOX_FORWARD_HOST=localhost to keep them on this machine only.
  forwardHost: process.env.SADBOX_FORWARD_HOST ?? "0.0.0.0",
  // The scheme the UI's links open a forward with. The forward listener is
  // plain HTTP/TCP (it has no certificate of its own), so `http` is the truth
  // and the default — a link that works from the UI whatever scheme the UI
  // itself is on. `auto` follows the UI's own scheme (X-Forwarded-Proto) for a
  // reverse proxy that terminates TLS for the forward ports too, and `https`
  // forces it. A proxy can only front a forward port if sadbox is not using
  // the public address for it, so pair either with
  // SADBOX_FORWARD_HOST=127.0.0.1 (packaging/caddy/Caddyfile.example).
  // Workdir checkpoints kept per project: every rebuild and destroy copies the
  // VM's workdir to <data dir>/backups/projects/<project id>/ first
  // (core/backups.ts); pinned checkpoints are always kept and only the newest
  // `backupKeep` unpinned ones remain. 0 turns the copy off.
  backupKeep: envInt("SADBOX_BACKUP_KEEP", 3, 0, 50),
  // A workdir copy nobody asked for, every this many minutes, for the running
  // projects whose workdir changed since the last one (core/backups.ts). This
  // is what covers a VM that never stops; 0 turns it off.
  backupEveryMin: envInt("SADBOX_BACKUP_EVERY_MIN", 60, 0, 1440),
  // The supervisor's own SQLite file, copied at boot and every this many hours
  // (core/dbbackup.ts), the newest SADBOX_DB_BACKUP_KEEP kept. 0 turns it off.
  dbBackupHours: envInt("SADBOX_DB_BACKUP_HOURS", 24, 0, 720),
  dbBackupKeep: envInt("SADBOX_DB_BACKUP_KEEP", 7, 0, 100),
  forwardScheme: (() => {
    const v = (process.env.SADBOX_FORWARD_SCHEME ?? "http").toLowerCase();
    return v === "auto" || v === "https" ? v : "http";
  })(),
  // Outbound WebSockets (docs/WEBSOCKET-EGRESS-PLAN.md): the capability itself
  // is a host setting (core/flags.ts), on by default, with
  // SADBOX_WS_EGRESS=0/1 as a deployment veto/force. These are its bounds.
  // the longest a project grant may last, and the cap on a WS rule
  wsMaxMin: envInt("SADBOX_WS_MAX_MIN", 60, 5, 1_440),
  // sockets per project (each holds one guest carrier for its life)
  wsMaxSockets: envInt("SADBOX_WS_MAX_SOCKETS", 8, 1, 64),
  wsIdleMs: envInt("SADBOX_WS_IDLE_MS", 1_800_000, 10_000, 86_400_000),
  // sustained bytes/s per socket, in KB/s; above it the socket is closed
  wsRateKbps: envInt("SADBOX_WS_RATE_KBPS", 2_048, 16, 1_048_576),
  // total bytes each way per socket
  wsMaxMb: envInt("SADBOX_WS_MAX_MB", 512, 1, 1_048_576),
  // a credential-like value in a WS URL: warn by default, or refuse it
  wsUrlCredentials: process.env.SADBOX_WS_URL_CREDENTIALS === "block" ? "block" : "warn",
  // an extra CA (PEM path) trusted for the *upstream* side of a WebSocket, on
  // top of the system roots — for a private CA in front of a realtime service.
  // It never disables verification.
  wsUpstreamCa: process.env.SADBOX_WS_UPSTREAM_CA || undefined,
  // Named routes: <name>.<routeDomain> → one VM port, all through a single
  // HTTP listener. Empty disables the feature (and SADBOX_ROUTES_PORT is not
  // opened). The listener is loopback-only because a reverse proxy owns the
  // public name; Caddy must route *.<routeDomain> to it (packaging/caddy).
  routeDomain: process.env.SADBOX_ROUTE_DOMAIN || undefined,
  routesPort: Number(process.env.SADBOX_ROUTES_PORT ?? 7072),
  routesHost: process.env.SADBOX_ROUTES_HOST || "127.0.0.1",
  // how long a blocked request is held awaiting an approve/deny decision
  approvalTimeoutMs: Number(process.env.SADBOX_APPROVAL_TIMEOUT_MS ?? 120_000),
  // how long each VM's network request log is kept in the database, in days
  // (SADBOX_NET_LOG_DAYS; never less than 7)
  netLogDays: Math.max(7, Number(process.env.SADBOX_NET_LOG_DAYS) || 7),
  // per-user state dir — works the same for a repo checkout or an installed binary
  dataDir: process.env.SADBOX_DATA ?? join(homedir(), ".sadbox"),
  // A supervisor that will not come back (a container, a Kubernetes pod) should
  // power its VMs off on SIGTERM instead of being killed with them. Off by
  // default: a native install keeps VMs running across a restart, and finds
  // them again. The container image sets it.
  stopVmsOnExit: process.env.SADBOX_STOP_VMS_ON_EXIT === "1",
  // how long that may take before the process exits anyway; keep it below the
  // container's stop grace period / a pod's terminationGracePeriodSeconds
  shutdownTimeoutMs: envInt("SADBOX_SHUTDOWN_TIMEOUT_MS", 120_000, 5_000, 1_800_000),
  // base image every project VM boots from; built by `sadbox setup`.
  // fallbacks keep older dev checkouts working until they rebuild.
  baseImage: process.env.SADBOX_BASE_IMAGE ?? "sadbox-base:latest",
  baseImageFallbacks: ["sadbox-worker:latest", "sadbox-worker:spike-b"],
  containerBin: process.env.SADBOX_CONTAINER_BIN ?? "container",
  // where Apple's container service keeps each VM's files and configuration
  containerDataDir: process.env.SADBOX_CONTAINER_DATA ?? join(homedir(), "Library", "Application Support", "com.apple.container"),
  guestUser: "agent",
  guestHome: "/home/agent",
  guestWorkdir: "/home/agent/workdir",
  guestSecretsFile: "/home/agent/.sadbox/env",
  guestSecretsNamesFile: "/home/agent/.sadbox/env.names",
  guestNetEnvFile: "/home/agent/.sadbox/net.env",
  guestWorkdirEnvFile: "/home/agent/workdir/.env",
  // where the proxy CA lands in the guest, and the system bundle it feeds into
  guestCaPath: "/usr/local/share/ca-certificates/sadbox-proxy.crt",
  guestCaBundle: "/etc/ssl/certs/ca-certificates.crt",
  tmuxSession: "main",

  // ---- performance (docs/research/18, docs/PERFORMANCE-IMPROVEMENT-PLAN.md) ----
  // How long the detail view's guest probe (workdir size, `git status`, tmux,
  // free/df) is reused before it is refreshed behind the request. The cheap
  // resources endpoint is separate and still samples every few seconds.
  probeTtlMs: envInt("SADBOX_PROBE_TTL_MS", 30_000, 5_000, 120_000),
  // Smallest gap between two resource samples of one VM (the detail page polls
  // every 1.5 s; the sampler every 30 s).
  statsMinMs: envInt("SADBOX_STATS_MIN_MS", 3_000, 1_000, 30_000),
  // How long a project's checked-out branch is trusted before asking the VM again.
  branchTtlMs: envInt("SADBOX_BRANCH_TTL_MS", 30_000, 5_000, 120_000),
  // How long the `events` table keeps create/destroy/progress rows.
  eventsDays: envInt("SADBOX_EVENTS_DAYS", 30, 1, 3_650),
  // Rule/credential/DNS caches in the egress proxy (SADBOX_PROXY_CACHE=0 turns
  // them off; a rule or vault change invalidates them at once regardless).
  proxyCache: process.env.SADBOX_PROXY_CACHE !== "0",
  // Dev-only counters at /api/perf (per endpoint, per driver op, proxy caches).
  perf: process.env.SADBOX_PERF === "1",
};

// per-project proxy sockets (one per VM, so the proxy knows who is asking)
export const runDir = () => join(config.dataDir, "run");
export const dbPath = () => join(config.dataDir, "sadbox.db");
export const keyPath = () => join(config.dataDir, "master.key");

// proxy CA + reusable leaf material (generated on first proxy start)
export const caCertPath = () => join(config.dataDir, "proxy-ca.crt");
export const caKeyPath = () => join(config.dataDir, "proxy-ca.key");
export const proxyLeafKeyPath = () => join(config.dataDir, "proxy-leaf.key");
export const proxyLeafCsrPath = () => join(config.dataDir, "proxy-leaf.csr");
