import { totalmem } from "os";
import { db } from "../db";

export interface BaseToolPins {
  claude: string;     // "" = latest release at build time
  omp: string;
  opencode: string;
  bun: string;
  node: string;       // "" = the Node.js LTS line
  nvm: string;        // the nvm release itself (a plain version like v0.40.8)
}

/** What the base image bakes in when nothing is pinned. */
export const BASE_TOOL_DEFAULTS: BaseToolPins = {
  claude: "", omp: "", opencode: "", bun: "", node: "", nvm: "v0.40.8",
};

export const BASE_TOOL_KEYS = ["claude", "omp", "opencode", "bun", "node", "nvm"] as const;

export type ProjectSort = "created" | "last_used";

export interface Settings {
  defaultCpus: number;
  defaultMemoryMB: number;
  defaultDiskGB: number;   // sized volume mounted at the project workdir
  projectSort: ProjectSort; // project list order: newest created or last used
  baseTools: BaseToolPins; // versions baked into the base image (and applied to VMs)
  restoreWorkspace: boolean; // recreate the tmux windows/panes when a VM starts
  resumeAgents: boolean;     // run each pane's resume command in the restored workspace
  contextCompactPercent: number; // prompt to compact a conversation at this share of its context window
  notificationsEnabled: boolean; // browser notifications for pending approvals (app-wide default)
  notificationSound: boolean;    // play a sound with those notifications
}

const DEFAULTS: Settings = {
  defaultCpus: 4, defaultMemoryMB: 1024, defaultDiskGB: 10, projectSort: "created",
  baseTools: BASE_TOOL_DEFAULTS,
  restoreWorkspace: true, resumeAgents: true, contextCompactPercent: 70,
  notificationsEnabled: true, notificationSound: true,
};
const LIMITS = { cpus: [1, 16], memoryMB: [256, 65536], diskGB: [1, 500], contextCompactPercent: [40, 95] };

/** A pin the build and the updater can use safely: empty (latest) or a plain
 *  version token. Anything else is a typo, not a shell fragment. */
function cleanPin(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (s.length > 40 || !/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(s)) {
    throw new Error(`not a version: ${JSON.stringify(s)} (use a number like 1.4.5, or leave it empty for latest)`);
  }
  return s;
}

/** Stored pins, filled in from the defaults. A missing nvm pin keeps the nvm
 *  release the image has always shipped with. The installers differ about a
 *  leading `v` (nvm's URL needs one; Claude's script rejects it), so it is
 *  normalised here rather than left to each build step. */
export function cleanBaseTools(input: unknown): BaseToolPins {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const out = { ...BASE_TOOL_DEFAULTS };
  for (const key of BASE_TOOL_KEYS) {
    if (!(key in raw)) continue;
    const pin = cleanPin(raw[key]);
    out[key] = key === "nvm" ? (pin ? `v${pin.replace(/^v/i, "")}` : "") : pin.replace(/^v(?=\d)/i, "");
  }
  out.nvm = out.nvm || BASE_TOOL_DEFAULTS.nvm;
  return out;
}

/** A memory size someone asked for, checked: whole MB, within what sadbox
 *  allows and what this machine has. */
export function validMemoryMB(v: unknown): number {
  const n = Number(v);
  const [lo, hi] = LIMITS.memoryMB;
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`memory must be a whole number of MB between ${lo} and ${hi}`);
  const hostMB = Math.floor(totalmem() / 1024 / 1024);
  if (n > hostMB) throw new Error(`this machine has ${hostMB} MB of memory — a VM cannot have ${n} MB`);
  return n;
}

/** A vCPU count someone asked for, checked. Overcommitting the host is allowed
 *  (the hypervisor time-slices them), as the default settings already do. */
export function validCpus(v: unknown): number {
  const n = Number(v);
  const [lo, hi] = LIMITS.cpus;
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`CPUs must be a whole number between ${lo} and ${hi}`);
  return n;
}

export function getSettings(): Settings {
  const rows = db.query<{ key: string; value: string }, []>("SELECT key, value FROM settings").all();
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  let baseTools = { ...BASE_TOOL_DEFAULTS };
  try { baseTools = cleanBaseTools(JSON.parse(map.baseTools || "{}")); } catch {}
  return {
    defaultCpus: Number(map.defaultCpus ?? DEFAULTS.defaultCpus),
    defaultMemoryMB: Number(map.defaultMemoryMB ?? DEFAULTS.defaultMemoryMB),
    defaultDiskGB: Number(map.defaultDiskGB ?? DEFAULTS.defaultDiskGB),
    projectSort: map.projectSort === "last_used" ? "last_used" : "created",
    baseTools,
    restoreWorkspace: map.restoreWorkspace !== "0",
    resumeAgents: map.resumeAgents !== "0",
    contextCompactPercent: clampInt(map.contextCompactPercent ?? DEFAULTS.contextCompactPercent, LIMITS.contextCompactPercent, DEFAULTS.contextCompactPercent),
    notificationsEnabled: map.notificationsEnabled !== "0",
    notificationSound: map.notificationSound !== "0",
  };
}

function clampInt(v: unknown, [lo, hi]: number[], fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const cur = getSettings();
  const next: Settings = {
    defaultCpus: patch.defaultCpus != null ? clampInt(patch.defaultCpus, LIMITS.cpus, cur.defaultCpus) : cur.defaultCpus,
    defaultMemoryMB: patch.defaultMemoryMB != null ? clampInt(patch.defaultMemoryMB, LIMITS.memoryMB, cur.defaultMemoryMB) : cur.defaultMemoryMB,
    defaultDiskGB: patch.defaultDiskGB != null ? clampInt(patch.defaultDiskGB, LIMITS.diskGB, cur.defaultDiskGB) : cur.defaultDiskGB,
    projectSort: patch.projectSort === "last_used" ? "last_used" : patch.projectSort === "created" ? "created" : cur.projectSort,
    baseTools: patch.baseTools != null ? cleanBaseTools(patch.baseTools) : cur.baseTools,
    restoreWorkspace: patch.restoreWorkspace != null ? !!patch.restoreWorkspace : cur.restoreWorkspace,
    resumeAgents: patch.resumeAgents != null ? !!patch.resumeAgents : cur.resumeAgents,
    contextCompactPercent: patch.contextCompactPercent != null
      ? clampInt(patch.contextCompactPercent, LIMITS.contextCompactPercent, cur.contextCompactPercent)
      : cur.contextCompactPercent,
    notificationsEnabled: patch.notificationsEnabled != null ? !!patch.notificationsEnabled : cur.notificationsEnabled,
    notificationSound: patch.notificationSound != null ? !!patch.notificationSound : cur.notificationSound,
  };
  const up = db.query(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  db.transaction(() => {
    up.run("defaultCpus", String(next.defaultCpus));
    up.run("defaultMemoryMB", String(next.defaultMemoryMB));
    up.run("defaultDiskGB", String(next.defaultDiskGB));
    up.run("projectSort", next.projectSort);
    up.run("baseTools", JSON.stringify(next.baseTools));
    up.run("restoreWorkspace", next.restoreWorkspace ? "1" : "0");
    up.run("resumeAgents", next.resumeAgents ? "1" : "0");
    up.run("contextCompactPercent", String(next.contextCompactPercent));
    up.run("notificationsEnabled", next.notificationsEnabled ? "1" : "0");
    up.run("notificationSound", next.notificationSound ? "1" : "0");
  })();
  return next;
}

export const settingsLimits = LIMITS;
