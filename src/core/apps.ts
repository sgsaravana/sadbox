// Optional apps: software a project may install on top of the base image. Kept
// out of the image so a VM only carries (and its disk only holds) what it needs.
// Chosen at create or installed later from the project's detail view; a Rebuild
// puts the chosen ones back.
import { config } from "../config";
import { getDriver } from "../driver";
import { LONG_TASK_MS } from "../driver/types";
import { duringSetup } from "../net/setup";

export interface OptionalApp {
  id: string;
  label: string;
  summary: string;
  note?: string;          // how to use it in a VM without a desktop
  packages: string[];     // apt packages installed as root
  binary: string;         // what "installed" means
  versionCmd: string;     // prints the version
  approxMB?: number;      // rough installed + download size, shown in the UI
  service?: AppService;   // a daemon the app needs (the guest has no systemd)
}

/** How an optional app's daemon is run in a VM. Commands are root shell,
 *  idempotent, and run after install, after an update and on every boot. */
interface AppService {
  start: string;
  stop?: string;
  running?: string;       // exits 0 while the daemon runs
}

/** Installed state, probed from the VM itself. `running` is null for an app
 *  without a service, and for a stopped VM (nothing can be probed there). */
export interface OptionalAppView extends OptionalApp {
  installed: boolean;
  version: string | null;
  running: boolean | null;
}

// Order = display order. Add an app here and it appears on the create form and
// every project's detail view; no other change is needed.
export const OPTIONAL_APPS: OptionalApp[] = [
  {
    id: "blender",
    label: "Blender",
    summary: "3D modelling, rendering, and video editing.",
    note: "The VM has no desktop: use it from the terminal, for example `blender -b scene.blend -f 1`.",
    packages: ["blender"],
    binary: "blender",
    versionCmd: "blender --version",
    approxMB: 800,
  },
  {
    id: "docker",
    label: "Docker",
    summary: "Docker Engine, CLI, Compose and Buildx for containers inside the VM.",
    note: "The daemon starts with the VM. On kernels without Docker's bridge modules, run containers with --network=host (they share the VM's network, so port forwards and routes reach them).",
    packages: ["docker.io", "docker-compose", "docker-buildx"],
    binary: "docker",
    versionCmd: "docker --version",
    approxMB: 600,
    service: {
      // dockerd is started here because the guest has no systemd. It inherits
      // the VM's proxy env, and the socket is opened to the agent user so
      // `docker ps` works without a new login shell. The Cloud Hypervisor guest
      // kernel has no netfilter or bridge support, so the daemon starts
      // without Docker's bridge there; host networking still works.
      start: `[ -f ${config.guestNetEnvFile} ] && . ${config.guestNetEnvFile}; ` +
        `usermod -aG docker agent >/dev/null 2>&1 || true; ` +
        `if ! pgrep -x dockerd >/dev/null 2>&1; then ` +
          `mkdir -p /var/log; args=""; ` +
          `if ! iptables -t nat -L -n >/dev/null 2>&1; then ` +
            `args="--iptables=false --ip6tables=false --ip-forward=false --bridge=none"; ` +
          `fi; ` +
          `setsid dockerd $args >/var/log/dockerd.log 2>&1 < /dev/null & ` +
        `fi; ` +
        `i=0; while [ ! -S /var/run/docker.sock ] && [ $i -lt 50 ]; do i=$((i+1)); sleep 0.2; done; ` +
        `chmod 0666 /var/run/docker.sock 2>/dev/null || true; ` +
        `pgrep -x dockerd >/dev/null 2>&1 || { tail -n 20 /var/log/dockerd.log 2>/dev/null; false; }`,
      stop: `pkill -x dockerd >/dev/null 2>&1 || true; ` +
        `i=0; while pgrep -x dockerd >/dev/null 2>&1 && [ $i -lt 50 ]; do i=$((i+1)); sleep 0.2; done`,
      running: "pgrep -x dockerd >/dev/null 2>&1",
    },
  },
];

const byId = new Map(OPTIONAL_APPS.map((a) => [a.id, a]));

export function optionalAppCatalog(): OptionalApp[] {
  // how a daemon is started is the supervisor's business, not the UI's
  return OPTIONAL_APPS.map(({ service, ...app }) => app);
}

/** One catalog app, or a clear error for an unknown id. */
export function optionalApp(id: unknown): OptionalApp {
  const app = byId.get(String(id ?? "").trim());
  if (!app) throw new Error(`unknown optional app: ${String(id ?? "")}`);
  return app;
}

/** Ids from a create request: known, lowercased, de-duplicated. Unknown ids
 *  are refused rather than silently dropped, so a typo is noticed. */
export function normalizeAppIds(input: unknown): string[] {
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string" ? input.split(",") : [];
  const ids = raw.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length) throw new Error(`unknown optional app(s): ${[...new Set(unknown)].join(", ")}`);
  return [...new Set(ids)];
}

/** Ids stored on a project row, in catalog order. An id the catalog no longer
 *  has is dropped: a row from a newer/older build must not break a create. */
export function storedAppIds(json: string | null | undefined): string[] {
  let parsed: unknown = [];
  try { parsed = JSON.parse(json || "[]"); } catch {}
  const ids = new Set(Array.isArray(parsed) ? parsed.map(String) : []);
  return OPTIONAL_APPS.filter((a) => ids.has(a.id)).map((a) => a.id);
}

// --- guest probe ------------------------------------------------------------
// One line per app, folded into the project's existing guest probe (so the
// detail view learns what is installed without a second exec). The version
// comes from dpkg rather than the program itself: `blender --version` is fast
// but not free, and this runs on every detail refresh.
const probeKey = (id: string) => `app_${id.replace(/[^a-z0-9]/gi, "_")}`;
const runningKey = (id: string) => `${probeKey(id)}_running`;

export function optionalAppProbe(): string {
  return OPTIONAL_APPS.map((a) => {
    const installed = `command -v ${a.binary} >/dev/null 2>&1`;
    let line = `${installed} && echo "${probeKey(a.id)}=$(dpkg-query -W ${a.packages[0]} 2>/dev/null | cut -f2)"`;
    if (a.service?.running) line += `; ${installed} && ${a.service.running} && echo "${runningKey(a.id)}=1"`;
    return line;
  }).join("; ");
}

function cleanVersion(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  // Debian's "4.3.2+dfsg-2" → "4.3.2"; a plain "4.3.2" stays as it is
  return t.match(/\d+(?:\.\d+)+(?:[a-z]\d*)?/i)?.[0] ?? t.match(/\d+[\w.\-]*/)?.[0] ?? t;
}

/** The catalog with each app's state, from the project's guest probe. When the
 *  VM is not running there is nothing to probe, so `fallbackIds` (the choice
 *  recorded on the project) stands in for the installed list. */
export function optionalAppsFromGuest(
  guest: Record<string, string>,
  fallbackIds?: string[] | null,
): OptionalAppView[] {
  const fallback = fallbackIds ? new Set(fallbackIds) : null;
  return OPTIONAL_APPS.map(({ service, ...app }) => {
    const raw = guest[probeKey(app.id)];
    return {
      ...app,
      installed: fallback ? fallback.has(app.id) : raw != null,
      version: raw ? cleanVersion(raw) : null,
      running: service ? (fallback ? null : guest[runningKey(app.id)] === "1") : null,
    };
  });
}

// --- installing in a VM -----------------------------------------------------
const driver = getDriver();

function aptEnv(): string {
  return `[ -f ${config.guestNetEnvFile} ] && . ${config.guestNetEnvFile}; ` +
    `export DEBIAN_FRONTEND=noninteractive; `;
}

function pkgList(app: OptionalApp): string {
  return app.packages.map((p) => p.replace(/[^a-zA-Z0-9.+_-]/g, "")).filter(Boolean).join(" ");
}

/** Install (or refresh) an app's packages as root. Network goes through the
 *  project's proxy, so callers open the provisioning window around it. */
export async function installAppInGuest(ref: string, app: OptionalApp): Promise<void> {
  const cmd = aptEnv() +
    `apt-get update -qq && apt-get install -y -qq --no-install-recommends ` +
    `-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold ${pkgList(app)}`;
  const r = await driver.exec(ref, ["sh", "-c", cmd], { user: "root", timeoutMs: LONG_TASK_MS });
  if (r.exitCode !== 0) {
    const why = (r.stderr || r.stdout).trim().slice(-500);
    throw new Error(`${app.label} could not be installed${why ? `: ${why}` : ""}`);
  }
}

/** Remove an app's packages (the VM's disk keeps any dependencies they pulled,
 *  as apt leaves them for other packages). A daemon is stopped first: apt must
 *  not replace the binary of a running service. */
export async function removeAppFromGuest(ref: string, app: OptionalApp): Promise<void> {
  await stopAppInGuest(ref, app).catch(() => {});
  const r = await driver.exec(ref, ["sh", "-c", aptEnv() + `apt-get remove -y -qq ${pkgList(app)}`], {
    user: "root", timeoutMs: LONG_TASK_MS,
  });
  if (r.exitCode !== 0) {
    const why = (r.stderr || r.stdout).trim().slice(-500);
    throw new Error(`${app.label} could not be removed${why ? `: ${why}` : ""}`);
  }
}

/** The version the VM now has, or null if the binary is not there. */
export async function guestAppVersion(ref: string, app: OptionalApp): Promise<string | null> {
  const r = await driver.exec(ref, ["sh", "-c",
    `command -v ${app.binary} >/dev/null 2>&1 && ${app.versionCmd} 2>/dev/null | head -1`]);
  return r.exitCode === 0 ? cleanVersion(r.stdout) : null;
}

/** Start an app's daemon (a no-op for an app without one). Returns true when
 *  there was a service to start. */
export async function startAppInGuest(ref: string, app: OptionalApp): Promise<boolean> {
  if (!app.service) return false;
  const r = await driver.exec(ref, ["sh", "-c", app.service.start], { user: "root", timeoutMs: 60_000 });
  if (r.exitCode !== 0) {
    const why = (r.stderr || r.stdout).trim().slice(-500);
    throw new Error(`${app.label} could not be started${why ? `: ${why}` : ""}`);
  }
  return true;
}

/** Stop an app's daemon (a no-op for an app without one). */
export async function stopAppInGuest(ref: string, app: OptionalApp): Promise<boolean> {
  if (!app.service?.stop) return false;
  const r = await driver.exec(ref, ["sh", "-c", app.service.stop], { user: "root", timeoutMs: 60_000 });
  if (r.exitCode !== 0) {
    const why = (r.stderr || r.stdout).trim().slice(-500);
    throw new Error(`${app.label} could not be stopped${why ? `: ${why}` : ""}`);
  }
  return true;
}

/** Upgrade an installed app to the newest package the VM's Debian release has,
 *  and restart its daemon so it runs the new binary. The caller opens the
 *  provisioning window: apt needs the proxy. */
export async function updateAppInGuest(
  ref: string,
  app: OptionalApp,
): Promise<{ previous: string | null; version: string | null; updated: boolean }> {
  const previous = await guestAppVersion(ref, app).catch(() => null);
  const cmd = aptEnv() +
    `apt-get update -qq && apt-get install -y -qq --no-install-recommends ` +
    `-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold ` +
    `--only-upgrade ${pkgList(app)}`;
  const r = await driver.exec(ref, ["sh", "-c", cmd], { user: "root", timeoutMs: LONG_TASK_MS });
  if (r.exitCode !== 0) {
    const why = (r.stderr || r.stdout).trim().slice(-500);
    throw new Error(`${app.label} could not be updated${why ? `: ${why}` : ""}`);
  }
  // an upgraded package has a new daemon binary: restart it
  if (app.service) {
    await stopAppInGuest(ref, app).catch(() => {});
    await startAppInGuest(ref, app);
  }
  const version = await guestAppVersion(ref, app);
  return { previous, version, updated: !!version && version !== previous };
}

/** Install several optional apps — and any `extras` package names — in one
 *  apt update and two installs at most, instead of update+install per app
 *  (S-03). Best effort, like provisionApp: an offline registry must not fail
 *  the whole create. */
export async function provisionApps(
  projectId: string,
  ref: string,
  apps: OptionalApp[],
  extras: string[],
  log: (type: string, detail: string) => void,
): Promise<void> {
  if (!apps.length && !extras.length) return;
  for (const app of apps) log("app.install", `${app.label} — installing`);
  if (extras.length) log("app.install", `extra packages: ${extras.join(", ")}`);
  let appFailure = "", extraFailure = "";
  try {
    await duringSetup(projectId, async () => {
      const up = await driver.exec(ref, ["sh", "-c", aptEnv() + "apt-get update -qq"], { user: "root", timeoutMs: LONG_TASK_MS });
      if (up.exitCode !== 0) { appFailure = extraFailure = `apt-get update: exit ${up.exitCode}`; return; }
      if (extras.length) {
        const r = await driver.exec(ref, ["sh", "-c",
          aptEnv() + `for p in ${extras.join(" ")}; do command -v "$p" >/dev/null 2>&1 || apt-get install -y -qq "$p" || exit 6; done`],
          { user: "root", timeoutMs: LONG_TASK_MS });
        if (r.exitCode !== 0) extraFailure = `exit ${r.exitCode}`; // the optional apps still get their turn
      }
      if (apps.length) {
        const pkgs = [...new Set(apps.flatMap((a) => a.packages))].map((p) => p.replace(/[^a-zA-Z0-9.+_-]/g, "")).filter(Boolean).join(" ");
        const r = await driver.exec(ref, ["sh", "-c",
          aptEnv() + `apt-get install -y -qq --no-install-recommends ` +
            `-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold ${pkgs}`],
          { user: "root", timeoutMs: LONG_TASK_MS });
        if (r.exitCode !== 0) appFailure = `exit ${r.exitCode}`;
      }
    });
  } catch (e) { appFailure = e instanceof Error ? e.message : String(e); }
  for (const app of apps) {
    if (appFailure) { log("app.install.error", `${app.label}: ${appFailure}`); continue; }
    try {
      if (await startAppInGuest(ref, app)) log("app.service", `${app.label} daemon started`);
    } catch (e) {
      log("app.service.error", `${app.label}: ${e instanceof Error ? e.message : e}`);
    }
    let version: string | null = null;
    try { version = await guestAppVersion(ref, app); } catch {}
    log("app.installed", `${app.label}${version ? ` ${version}` : ""}`);
  }
  if (extras.length && extraFailure) log("app.install.error", `extra packages: ${extraFailure}`);
}

/** Install and record it in one call, for provisioning a new/rebuilt VM.
 *  Best effort: an offline registry must not fail the whole create. */
export async function provisionApp(
  projectId: string,
  ref: string,
  app: OptionalApp,
  log: (type: string, detail: string) => void,
): Promise<void> {
  log("app.install", `${app.label} — installing`);
  try {
    await duringSetup(projectId, () => installAppInGuest(ref, app));
    try {
      if (await startAppInGuest(ref, app)) log("app.service", `${app.label} daemon started`);
    } catch (e) {
      log("app.service.error", `${app.label}: ${e instanceof Error ? e.message : e}`);
    }
    const version = await guestAppVersion(ref, app);
    log("app.installed", `${app.label}${version ? ` ${version}` : ""}`);
  } catch (e) {
    log("app.install.error", `${app.label}: ${e instanceof Error ? e.message : e}`);
  }
}
