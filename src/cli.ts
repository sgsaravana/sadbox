import { existsSync, mkdirSync } from "fs";
import { homedir } from "os";
import { config, keyPath, VERSION } from "./config";
import { keychainGet, keychainSet } from "./core/keychain";
import { MASTER_KEYCHAIN_SERVICE, keychainAccountFor } from "./core/masterkey";
import {
  exportMasterKey,
  formatMasterKeyDoctorLine,
  formatMasterKeyStatus,
  inspectMasterKey,
  migrateMasterKey,
  type KeyAdminContext,
} from "./core/keyadmin";
import { buildBaseImage } from "./core/baseimage";
import { getDriver } from "./driver";
import { dockerStatus } from "./driver/docker";
import { diskCloneLine, reflinkProbe } from "./core/diskclone";
import { installService, serviceStatus, uninstallService } from "./core/service";
import { parseUpdateArgs, runUpdate } from "./core/update";
import { CH_VERSION, ensureVmm, virtiofsdBin, vmmProblems } from "./driver/kvm/vmm";
import { VFKIT_VERSION, ensureVmm as ensureVz, vmmProblems as vzProblems } from "./driver/vz/vmm";

/** Whether agent history can be kept on this machine (shared into VMs), and why not. */
function sharingNote(): string {
  if (getDriver().capabilities.sharedMount) return "✓ virtiofsd (agent history is kept on this machine)";
  if (virtiofsdBin()) return "· virtiofsd cannot map the VM user's id (needs 1.11+) and this user is not uid 1000 — agent history stays in each VM";
  return "· virtiofsd not found — agent history stays in each VM (install the virtiofsd package to keep it here)";
}
import { startServer } from "./api/http";
import { refreshGuestRelays, startProxy } from "./net/proxy";
import { startLoginLoop } from "./core/logins";
import { startSettingsLoop } from "./core/agentsettings";
import { startWorkspaceLoop } from "./core/workspace";
import { startConnectionMonitor } from "./core/connectivity";
import { join } from "path";
import { migrateLegacyBackups, startSnapshotLoop } from "./core/backups";
import { dbBackupDir, listDbBackups, startDatabaseBackupLoop } from "./core/dbbackup";
import { recoverInterruptedProjects, refFor, stopAllProjects } from "./core/projects";
import { getFlag } from "./core/flags";
import { db } from "./db";
import { startClaudeRefresher } from "./net/claudeoauth";
import { migrateGitTokens } from "./core/gittoken";
import { recoverProjectConnection, startResourceSampler } from "./core/projects";
import { startEventRetention } from "./db";
import { startForwards } from "./net/forwards";
import { startRoutes } from "./net/routes";
import { MIN_PASSWORD, authEnabled, ensurePassword, initialPasswordFile, setPassword } from "./core/auth";
import { isDrvFsPath, isWsl, wslDoctorLines, wslInfo, wslSetupNote } from "./core/wsl";
import { LICENSE, LICENSE_FOOTER } from "./core/license";

const BIN = config.containerBin;

function masterKeyContext(): KeyAdminContext {
  const keychain = process.platform === "darwin"
    ? {
      service: MASTER_KEYCHAIN_SERVICE,
      account: keychainAccountFor(config.dataDir, join(homedir(), ".sadbox")),
      get: keychainGet,
      set: keychainSet,
    }
    : undefined;
  return {
    envKey: config.masterKey,
    envFile: config.masterKeyFile,
    filePath: keyPath(),
    keychain,
    keychainEnabled: config.keychain,
  };
}

function masterKeyDoctorLine(): string {
  try {
    return formatMasterKeyDoctorLine(inspectMasterKey(masterKeyContext()));
  } catch (e) {
    return `⚠ master key: ${e instanceof Error ? e.message : e}`;
  }
}

function keyCommand(argv: string[]) {
  const sub = argv[3] ?? "status";
  if (sub !== "status" && sub !== "migrate" && sub !== "export") {
    console.error("usage: sadbox key [status | migrate | export]");
    process.exit(1);
  }
  const ctx = masterKeyContext();
  try {
    if (sub === "status") {
      console.log(formatMasterKeyStatus(inspectMasterKey(ctx)));
      return;
    }
    if (sub === "migrate") {
      const r = migrateMasterKey(ctx);
      if (r.action === "imported") {
        console.log(`✓ imported the data-dir master key into the macOS Keychain (${r.fingerprint}); removed the old keyfile`);
      } else if (r.action === "cleaned") {
        console.log(`✓ removed the legacy keyfile; it matched the macOS Keychain key (${r.fingerprint})`);
      } else if (r.action === "ready") {
        console.log(`✓ macOS Keychain master key is ready; no legacy keyfile present (${r.fingerprint})`);
      } else {
        console.log(`✓ created a new master key in the macOS Keychain (${r.fingerprint})`);
      }
      return;
    }
    const r = exportMasterKey(ctx);
    if (r.action === "already") {
      console.log(`✓ ${r.path} already matches the macOS Keychain key (${r.fingerprint})`);
    } else {
      console.log(`✓ exported the macOS Keychain master key to ${r.path} (0600, ${r.fingerprint})`);
      console.log("  now set SADBOX_KEYCHAIN=0 in the LaunchAgent and reload it with `launchctl bootout` + `launchctl bootstrap`");
    }
  } catch (e) {
    console.error(`✗ ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}

async function sh(cmd: string[], opts: { inherit?: boolean } = {}) {
  const proc = Bun.spawn(cmd, {
    stdout: opts.inherit ? "inherit" : "pipe",
    stderr: opts.inherit ? "inherit" : "pipe",
  });
  const out = opts.inherit ? "" : await new Response(proc.stdout).text();
  const code = await proc.exited;
  return { code, out: out.trim() };
}

async function has(bin: string) {
  return (await sh(["sh", "-c", `command -v ${bin}`])).code === 0;
}

/** Docker with BuildKit, which the image and kernel builds need; exit with the fix when it is missing. */
async function requireDocker() {
  const s = await dockerStatus();
  if (!s.ok) {
    console.error(`✗ ${s.error}${s.fix ? `\n    fix: ${s.fix}` : ""}`);
    process.exit(1);
  }
  console.log("✓ docker (BuildKit)");
}

/** The same check as one line in `sadbox doctor`. */
async function dockerLine() {
  const s = await dockerStatus();
  console.log(s.ok ? "✓ docker with BuildKit (builds the VM image)" : `✗ ${s.error} (fix: ${s.fix})`);
}

/** Linux: KVM, Cloud Hypervisor and its kernel, docker for the image. */
async function setupKvm() {
  const host = vmmProblems().filter((p) => !p.fix?.startsWith("sadbox setup"));
  for (const p of host) console.error(`✗ ${p.error}${p.fix ? `\n    fix: ${p.fix}` : ""}`);
  if (host.length) process.exit(1);
  console.log("✓ /dev/kvm");
  await requireDocker();
  await ensureVmm((msg) => console.log(`→ ${msg}…`));
  console.log(`✓ Cloud Hypervisor ${CH_VERSION} and its guest kernel`);
  console.log(sharingNote());
}

/** Intel Mac (or SADBOX_DRIVER=vz): vfkit, the guest kernel, docker for the image. */
async function setupVz() {
  const host = vzProblems().filter((p) => !p.fix?.startsWith("sadbox setup"));
  for (const p of host) console.error(`✗ ${p.error}${p.fix ? `\n    fix: ${p.fix}` : ""}`);
  if (host.length) process.exit(1);
  console.log("✓ Virtualization.framework");
  await requireDocker();
  await ensureVz((msg) => console.log(`→ ${msg}…`));
  console.log(`✓ vfkit ${VFKIT_VERSION}`);
  console.log("✓ guest kernel and initramfs");
  console.log("✓ virtio-fs (agent history is kept on this machine)");
}

async function setup() {
  console.log(`sadbox setup (v${VERSION})\n`);
  if (process.env.SADBOX_SKIP_IMAGE_BUILD === "1") {
    console.error("✗ this deployment uses a prebuilt base disk (SADBOX_SKIP_IMAGE_BUILD=1).");
    console.error("  There is no Docker here by design: build and publish the disk, then pull it (packaging/eks).");
    process.exit(1);
  }
  const wsl = wslInfo();
  if (wsl) {
    console.log(`⚠ ${wslSetupNote(wsl)}`);
    if (isDrvFsPath(config.dataDir)) {
      console.error(`✗ the data dir is on a Windows drive (${config.dataDir})`);
      console.error("    set SADBOX_DATA to a path inside the distro, e.g. export SADBOX_DATA=$HOME/.sadbox");
      process.exit(1);
    }
  }
  if (getDriver().name === "kvm") {
    await setupKvm();
    mkdirSync(config.dataDir, { recursive: true });
    console.log(`✓ data dir ${config.dataDir}`);
    console.log(diskCloneLine(await reflinkProbe(config.dataDir)));
    console.log(`→ building base image ${config.baseImage} and its VM disk (a few minutes)…`);
    await buildBaseImage({ inherit: true });
    console.log("\n✓ setup complete — run 'sadbox serve' and open http://localhost:7070");
    return;
  }

  if (getDriver().name === "vz") {
    await setupVz();
    mkdirSync(config.dataDir, { recursive: true });
    console.log(`✓ data dir ${config.dataDir}`);
    console.log(`→ building base image ${config.baseImage} and its VM disk (a few minutes)…`);
    await buildBaseImage({ inherit: true });
    console.log("\n✓ setup complete — run 'sadbox serve' and open http://localhost:7070");
    return;
  }

  if (!(await has(BIN))) {
    console.error(`✗ Apple '${BIN}' CLI not found. Install it:  brew install container`);
    process.exit(1);
  }
  console.log(`✓ ${BIN} CLI present`);

  // ensure the container system service is up (idempotent)
  const status = await sh([BIN, "system", "status"]);
  if (status.code !== 0) {
    console.log("→ starting container system…");
    await sh([BIN, "system", "start", "--disable-kernel-install"], { inherit: true });
    await sh([BIN, "system", "kernel", "set", "--recommended"], { inherit: true });
  } else {
    console.log("✓ container system running");
  }

  mkdirSync(config.dataDir, { recursive: true });
  console.log(`✓ data dir ${config.dataDir}`);

  console.log(`→ building base image ${config.baseImage} (a few minutes)…`);
  await buildBaseImage({ inherit: true });
  console.log("\n✓ setup complete — run 'sadbox serve' and open http://localhost:7070");
}

async function doctor() {
  console.log(`sadbox v${VERSION}`);
  console.log(`data dir:      ${config.dataDir}`);
  console.log(`base image:   ${config.baseImage}`);
  console.log(masterKeyDoctorLine());
  const wsl = wslInfo();
  if (wsl) {
    for (const line of wslDoctorLines(wsl, existsSync("/dev/kvm"), config.dataDir)) console.log(line);
  }
  const driver = getDriver();
  if (driver.name === "kvm") {
    const problems = vmmProblems();
    for (const p of problems) console.log(`✗ ${p.error}${p.fix ? ` (fix: ${p.fix})` : ""}`);
    if (!problems.length) console.log(`✓ KVM and Cloud Hypervisor ${CH_VERSION}`);
    console.log(`${(await driver.images.recipe(config.baseImage)) !== undefined ? "✓" : "✗"} VM disk built (${config.baseImage})`);
    console.log(diskCloneLine(await reflinkProbe(config.dataDir)));
    await dockerLine();
    console.log(sharingNote());
    console.log(`${(await has("openssl")) ? "✓" : "✗"} openssl (egress proxy TLS interception)`);
    console.log(`proxy port:   ${config.proxyPort}`);
    console.log(namedRoutesLine());
    console.log(guestRelayLine(driver.name));
    console.log(wsEgressLine());
    return;
  }
  if (driver.name === "vz") {
    const problems = vzProblems();
    for (const p of problems) console.log(`✗ ${p.error}${p.fix ? ` (fix: ${p.fix})` : ""}`);
    if (!problems.length) console.log(`✓ Virtualization.framework and vfkit ${VFKIT_VERSION}`);
    console.log(`${(await driver.images.recipe(config.baseImage)) !== undefined ? "✓" : "✗"} VM disk built (${config.baseImage})`);
    await dockerLine();
    console.log("✓ virtio-fs (agent history is kept on this machine)");
    console.log(`${(await has("openssl")) ? "✓" : "✗"} openssl (egress proxy TLS interception)`);
    console.log(`proxy port:   ${config.proxyPort}`);
    console.log(namedRoutesLine());
    console.log(guestRelayLine(driver.name));
    console.log(wsEgressLine());
    return;
  }
  const bin = await has(BIN);
  console.log(`${bin ? "✓" : "✗"} ${BIN} CLI`);
  if (bin) {
    const sys = await sh([BIN, "system", "status"]);
    console.log(`${sys.code === 0 ? "✓" : "✗"} container system running`);
    const img = await sh([BIN, "image", "inspect", config.baseImage]);
    console.log(`${img.code === 0 ? "✓" : "✗"} base image built (${config.baseImage})`);
    if (img.code === 0) {
      const agent = await driver.images.probe(config.baseImage, "test -x /usr/local/bin/sadbox-agent && echo yes").catch(() => null);
      console.log(`${agent?.stdout.includes("yes") ? "✓" : "✗"} guest agent in the base image (fast exec)`);
    }
  }
  console.log(`fast exec:   ${config.fastExec ? "on" : "off (CLI; SADBOX_FAST_EXEC=0)"}`);
  const ssl = await has("openssl");
  console.log(`${ssl ? "✓" : "✗"} openssl (egress proxy TLS interception)`);
  console.log(`proxy port:   ${config.proxyPort}`);
  console.log(namedRoutesLine());
  console.log(guestRelayLine(driver.name));
  console.log(wsEgressLine());
  console.log(backupsLine());
}

function wsEgressLine(): string {
  const f = getFlag("wsEgress");
  if (!f.value) {
    const why = f.source === "environment" ? `${f.env}=0` : "enable it in Settings → Features";
    return `outbound ws:  off (${why})`;
  }
  const n = db.query<{ n: number }, [number]>(
    "SELECT COUNT(*) AS n FROM projects WHERE state != 'destroyed' AND ws_egress_until > ?",
  ).get(Date.now())?.n ?? 0;
  const source = f.source === "environment" ? `${f.env}=1` : "Settings → Features";
  return `outbound ws:  on (${source}; ${n} project${n === 1 ? "" : "s"} with a grant, ${config.wsMaxMin} min max)`;
}

function backupsLine(): string {
  const dbs = listDbBackups();
  const last = dbs[0];
  const dbPart = config.dbBackupKeep <= 0
    ? "db backups:    off (SADBOX_DB_BACKUP_KEEP=0)"
    : `db backups:    ${dbs.length} in ${dbBackupDir()}${last ? ` (last ${last.at.slice(0, 16).replace("T", " ")} UTC)` : " — none yet"}`;
  const workdir = config.backupKeep <= 0
    ? "workdir copies: off (SADBOX_BACKUP_KEEP=0)"
    : `workdir copies: up to ${config.backupKeep} per project${config.backupEveryMin > 0 ? `, every ${config.backupEveryMin} min` : ""} in ${join(config.dataDir, "backups")}`;
  return `${dbPart}\n${workdir}`;
}

function namedRoutesLine(): string {
  return config.routeDomain
    ? `named routes: <name>.${config.routeDomain} → ${config.routesHost}:${config.routesPort}`
    : "named routes: off (set SADBOX_ROUTE_DOMAIN to enable)";
}

/** A-02: the guest relay carries forwards/routes/links when the driver can
 *  reach a guest socket, which needs the agent. */
function guestRelayLine(driverName: string): string {
  if (!config.persistentRelay) return "guest relay: off (SADBOX_PERSISTENT_RELAY=0)";
  if (driverName === "container" && !config.fastExec) return "guest relay: off (needs fast exec)";
  return `guest relay: ${config.guestBridgeSocket} (forwards, routes and links)`;
}

/** Read a line from the terminal without echoing it (falls back to a plain
 *  read when stdin is not a TTY, e.g. `echo pw | sadbox passwd`). */
async function readSecret(label: string): Promise<string> {
  const tty = process.stdin.isTTY;
  process.stdout.write(label);
  if (tty) Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" });
  try {
    for await (const line of console) return line;
    return "";
  } finally {
    if (tty) { Bun.spawnSync(["stty", "echo"], { stdin: "inherit" }); process.stdout.write("\n"); }
  }
}

async function passwd() {
  const pw = await readSecret("New password: ");
  if (pw.length < MIN_PASSWORD) { console.error(`✗ password must be at least ${MIN_PASSWORD} characters`); process.exit(1); }
  if (process.stdin.isTTY && (await readSecret("Again: ")) !== pw) { console.error("✗ passwords do not match"); process.exit(1); }
  await setPassword(pw);
  console.log("✓ password set — every browser has been signed out");
  if (process.env.SADBOX_PASSWORD) console.log("⚠ SADBOX_PASSWORD is set in this environment and takes precedence over the stored password");
}

const HELP = `sadbox v${VERSION} — supervisor for microVM AI-agent sandboxes

Usage: sadbox <command>

  serve      Start the web supervisor (default)   http://localhost:${config.port}
  setup      Check deps, start the VM backend, build the base image
  update     Install the latest release (alias: upgrade; --check, --prerelease, --no-restart, --no-image)
  doctor     Report environment health
  service    install | uninstall | status — run the supervisor at boot (Linux/WSL 2, systemd)
  passwd     Set the sign-in password (signs every browser out)
  key        Inspect or move the vault master key (status | migrate | export)
  license    Print the MITNC-1.0 licence and the liability disclaimer
  version    Print version
  help       Show this help

Env: SADBOX_PORT, SADBOX_HOST, SADBOX_PASSWORD, SADBOX_AUTH=off, SADBOX_NETWORK, SADBOX_PROXY_PORT, SADBOX_PROXY_HOST,
     SADBOX_FORWARD_HOST, SADBOX_FORWARD_SCHEME (http | auto | https), SADBOX_DATA, SADBOX_BASE_IMAGE, SADBOX_NET_LOG_DAYS (network log retention, ≥ 7),
     SADBOX_STOP_VMS_ON_EXIT=1 (power VMs off on SIGTERM — containers and pods), SADBOX_SHUTDOWN_TIMEOUT_MS,
     SADBOX_WS_EGRESS=0/1 (outbound WebSockets: hard off / forced on; Settings → Features otherwise), SADBOX_WS_MAX_MIN, SADBOX_WS_MAX_SOCKETS, SADBOX_WS_IDLE_MS,
     SADBOX_WS_RATE_KBPS, SADBOX_WS_MAX_MB, SADBOX_WS_URL_CREDENTIALS (warn | block),
     SADBOX_ROUTE_DOMAIN (named routes, e.g. sadbox.example.com), SADBOX_ROUTES_PORT, SADBOX_ROUTES_HOST,
     SADBOX_PROBE_TTL_MS, SADBOX_STATS_MIN_MS, SADBOX_BRANCH_TTL_MS, SADBOX_EVENTS_DAYS,
     SADBOX_PROXY_CACHE=0 (off) / 1 (on), SADBOX_PERF=1 (/api/perf counters),
     SADBOX_KEYCHAIN=0 (force the data-dir master key on macOS), SADBOX_MASTER_KEY, SADBOX_MASTER_KEY_FILE,
     SADBOX_REPO / SADBOX_GITHUB_TOKEN (sadbox update)
SADBOX_DRIVER (container | kvm | vz), SADBOX_DOCKER_BIN
Linux: SADBOX_CH_BIN, SADBOX_KVM_KERNEL, SADBOX_VIRTIOFSD, SADBOX_KVM_RUN
Intel Mac: SADBOX_VFKIT_BIN, SADBOX_VZ_KERNEL, SADBOX_VZ_INITRD, SADBOX_VZ_RUN
Windows: run these commands inside WSL 2 (Windows 11 x64); see docs/windows-wsl2.md`;

export async function main(argv: string[]) {
  const cmd = argv[2] ?? "serve";
  switch (cmd) {
    case "serve":
      if (isWsl() && isDrvFsPath(config.dataDir)) {
        console.error(`✗ SADBOX_DATA is on a Windows drive (${config.dataDir}); Unix sockets and modes need the Linux filesystem.`);
        console.error("    move it inside the distro, e.g. export SADBOX_DATA=$HOME/.sadbox");
        process.exit(1);
      }
      // A container or a Kubernetes pod will not come back: give each VM the
      // chance to power off and sync its disk. A native install leaves this
      // off, so a supervisor restart keeps the VMs and finds them again.
      if (config.stopVmsOnExit) {
        let stopping = false;
        const shutdown = async (signal: string) => {
          if (stopping) return;
          stopping = true;
          console.log(`\n${signal}: stopping project VMs (SADBOX_STOP_VMS_ON_EXIT=1)`);
          const timer = setTimeout(() => {
            console.error(`✗ still stopping after ${Math.round(config.shutdownTimeoutMs / 1000)} s — exiting anyway`);
            process.exit(1);
          }, config.shutdownTimeoutMs);
          try {
            const r = await stopAllProjects({ backup: false });
            if (r.stopped.length) console.log(`stopped: ${r.stopped.join(", ")}`);
            for (const f of r.failed) console.error(`✗ ${f.name}: ${f.error}`);
          } catch (e) {
            console.error(`✗ stopping VMs: ${e instanceof Error ? e.message : e}`);
          }
          clearTimeout(timer);
          process.exit(0);
        };
        for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void shutdown(sig));
      }
      if (authEnabled()) {
        const generated = await ensurePassword();
        if (generated) {
          console.log("sadbox is MITNC-1.0-licensed and provided as is: you are responsible for the agents you run and for using it securely.");
          console.log("  see 'sadbox license' for the licence and the disclaimer");
          console.log(`sadbox sign-in password (generated): ${generated}`);
          console.log(`  also saved in ${initialPasswordFile()} — change it with 'sadbox passwd'`);
        }
      } else {
        console.log("⚠ sign-in is OFF (SADBOX_AUTH=off): anyone who can reach this port controls every VM");
      }
      // A crash during create/rebuild leaves its row in `creating`; nothing
      // owns it in this fresh process, so make it a retryable error first.
      recoverInterruptedProjects();
      migrateLegacyBackups();
      // A supervisor restart leaves each running VM's proxy relay holding the
      // previous process's dead carriers. Replace them before the API serves
      // requests, so in-VM programs (an agent working in a terminal) do not
      // see reset connections on their first request after a reload.
      await refreshGuestRelays();
      startServer();
      // egress proxy for the VMs; runs alongside the API. Non-fatal if it can't
      // start (e.g. openssl missing) — the UI/API still work, egress just isn't
      // filtered until it's available.
      startProxy().catch((e) => console.error(`⚠ proxy not started: ${e instanceof Error ? e.message : e}`));
      startForwards().catch((e) => console.error(`⚠ port forwards not started: ${e instanceof Error ? e.message : e}`));
      startRoutes().catch((e) => console.error(`⚠ named routes not started: ${e instanceof Error ? e.message : e}`));
      // agent logins: capture from running VMs, and Claude's refresh, owned by sadbox
      startLoginLoop();
      startSettingsLoop();
      startClaudeRefresher();
      // every 30 s, keep the terminal layout of each running VM for its next start
      startWorkspaceLoop(() => db.query<{ id: string; name: string; history_key: string | null }, []>(
        "SELECT id, name, history_key FROM projects WHERE state = 'running'").all()
        .map((r) => ({ ...r, ref: refFor(r.name) })));
      // ping every running VM periodically so an idle-dropped guest connection
      // is noticed and re-established (guest agent restart where supported)
      startConnectionMonitor(() => db.query<{ id: string; name: string }, []>(
        "SELECT id, name FROM projects WHERE state = 'running'").all()
        .map((r) => ({ id: r.id, ref: refFor(r.name) })), recoverProjectConnection);
      // sample resources every 30 s for the detail view's long-range graphs
      startResourceSampler();
      // progress events are kept for SADBOX_EVENTS_DAYS (default 30), pruned hourly
      startEventRetention();
      // a workdir copy for every running project that changed (SADBOX_BACKUP_EVERY_MIN),
      // and the supervisor's own database (SADBOX_DB_BACKUP_HOURS)
      startSnapshotLoop(() => db.query<{ id: string; name: string }, []>(
        "SELECT id, name FROM projects WHERE state = 'running'").all()
        .map((r) => ({ ...r, ref: refFor(r.name) })));
      startDatabaseBackupLoop();
      // git remote tokens stored the old way (real, in the VM) move to the vault
      migrateGitTokens().catch((e) => console.error(`⚠ git token migration: ${e instanceof Error ? e.message : e}`));
      break;
    case "setup": await setup(); break;
    case "update": case "upgrade":
      try { await runUpdate(parseUpdateArgs(argv.slice(3))); }
      catch (e) { console.error(`✗ ${e instanceof Error ? e.message : e}`); process.exit(1); }
      break;
    case "doctor": await doctor(); break;
    case "service": {
      const sub = argv[3] ?? "status";
      try {
        if (sub === "install") await installService(console.log);
        else if (sub === "uninstall") await uninstallService(console.log);
        else if (sub === "status") console.log(await serviceStatus());
        else { console.error("usage: sadbox service install | uninstall | status"); process.exit(1); }
      } catch (e) {
        console.error(`✗ ${e instanceof Error ? e.message : e}`);
        process.exit(1);
      }
      break;
    }
    case "passwd": await passwd(); break;
    case "key": keyCommand(argv); break;
    case "license": case "--license": console.log(`${LICENSE}\n\n${LICENSE_FOOTER}\n`); break;
    case "version": case "--version": case "-v": console.log(VERSION); break;
    case "help": case "--help": case "-h": console.log(HELP); break;
    default:
      console.error(`unknown command: ${cmd}\n`);
      console.log(HELP);
      process.exit(1);
  }
}
