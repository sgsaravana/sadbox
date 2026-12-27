// Agent settings kept by the supervisor, shared across every project.
//
// Each agent keeps personal preferences in files under the VM user's home
// (research/13): Claude Code in ~/.claude/settings.json and selected keys of
// ~/.claude.json, omp in ~/.omp/agent/config.yml, opencode in
// ~/.config/opencode/{opencode.json(c),cli.json}. They are stored in
// agent_settings (one row per tool + file) and copied into a VM before its
// agents can start, so a new, rebuilt or restarted VM starts with the model,
// theme, colours and other preferences already chosen.
//
// Changes made in any running VM are captured by the periodic loop and before
// stop/rebuild/destroy. Like logins, caption is copy-in, not a shared mount:
// one VM's config cannot be edited by another VM, and a current VM does not
// need to be rebuilt to get settings changed elsewhere.
import { createHash } from "crypto";
import { config } from "../config";
import { db, logEvent } from "../db";
import { getDriver } from "../driver";

export const SETTINGS_TOOLS = ["claude", "omp", "opencode"] as const;
export type SettingsTool = (typeof SETTINGS_TOOLS)[number];

interface Spot {
  tool: SettingsTool;
  /** Stable name under the tool in the settings store. */
  file: string;
  /** Path under the VM user's home. */
  guest: string;
  /** json/jsonc/yaml: preference document; json-keys: merge only known keys. */
  kind: "json" | "jsonc" | "yaml" | "json-keys";
  /** Top-level keys kept for a json-keys file. */
  keys?: string[];
}

// Paths checked against each agent's documented global preference files.
const SPOTS: Spot[] = [
  { tool: "claude", file: "settings.json", guest: ".claude/settings.json", kind: "json" },
  {
    tool: "claude", file: "claude.json", guest: ".claude.json", kind: "json-keys",
    // Account/onboarding/cache fields in ~/.claude.json are VM-specific and
    // never shared; these are the personal preferences that are.
    keys: [
      "theme", "model", "effortLevel", "editorMode", "tui", "verbose", "autoUpdates",
      "hasCompletedOnboarding", "lastOnboardingVersion", "installMethod", "outputStyle",
    ],
  },
  { tool: "omp", file: "config.yml", guest: ".omp/agent/config.yml", kind: "yaml" },
  { tool: "opencode", file: "opencode.jsonc", guest: ".config/opencode/opencode.jsonc", kind: "jsonc" },
  { tool: "opencode", file: "opencode.json", guest: ".config/opencode/opencode.json", kind: "json" },
  { tool: "opencode", file: "cli.json", guest: ".config/opencode/cli.json", kind: "json" },
];

const MAX_FILE_BYTES = 512 * 1024;
const enc = (s: string) => new TextEncoder().encode(s);

const SPOT_BY_TOOL_FILE = new Map(SPOTS.map((s) => [`${s.tool}/${s.file}`, s]));

// Credential-like keys in a settings JSON (env API keys, provider options,
// headers, tokens) never enter the shared store. The agents keep their real
// logins in the separate auth files handled by core/logins.ts.
const SECRET_SUFFIXES = [
  "apikey", "apikeys", "accesstoken", "refreshtoken", "idtoken", "token", "secret", "secrets",
  "password", "passwd", "authorization", "cookie", "cookies", "credential", "credentials",
];
function secretKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return SECRET_SUFFIXES.some((secret) => normalized === secret || normalized.endsWith(secret));
}

function stripSecretKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretKeys);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (secretKey(key)) continue;
    out[key] = stripSecretKeys(child);
  }
  return out;
}

/** JSONC (opencode's config) allows line/block comments and trailing commas. */
function stripJsonComments(raw: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < raw.length;) {
    const ch = raw[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < raw.length) { out += raw[i + 1]!; i += 2; continue; }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i++; continue; }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        if (raw[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripTrailingCommas(raw: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < raw.length) { out += raw[++i]!; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j]!)) j++;
      if (raw[j] === "}" || raw[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function normalizeCaptured(spot: Spot, raw: string): string | null {
  if (raw.length > MAX_FILE_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = spot.kind === "jsonc" ? JSON.parse(stripTrailingCommas(stripJsonComments(raw)))
      : spot.kind === "yaml" ? Bun.YAML.parse(raw)
      : JSON.parse(raw);
  } catch {
    return null; // malformed: never store an unsanitized raw copy
  }
  if (spot.kind === "json-keys") {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const picked: Record<string, unknown> = {};
    for (const key of spot.keys ?? []) {
      if (Object.hasOwn(parsed, key)) picked[key] = (parsed as Record<string, unknown>)[key];
    }
    return Object.keys(picked).length ? JSON.stringify(picked) : null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const cleaned = stripSecretKeys(parsed);
  if (cleaned && typeof cleaned === "object" && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0) return null;
  // Preserve comments/formatting when nothing sensitive was removed; once a
  // credential-like key is stripped, write back the cleaned document.
  if (JSON.stringify(cleaned) === JSON.stringify(parsed)) return raw;
  if (spot.kind === "yaml") {
    const text = Bun.YAML.stringify(cleaned, null, 2);
    return text.endsWith("\n") ? text : `${text}\n`;
  }
  return `${JSON.stringify(cleaned, null, 2)}\n`;
}

const hashOf = (tool: string, file: string, data: string) =>
  createHash("sha256").update(`${tool}\0${file}\0${data}`).digest("hex");

// ---- the guest scripts -------------------------------------------------------

const READ_SCRIPT = `const fs = require("fs"), path = require("path"), H = process.env.HOME, out = {};
const S = ${JSON.stringify(SPOTS.map(({ tool, file, guest }) => ({ tool, file, guest })))};
for (const s of S) {
  const p = path.join(H, s.guest);
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > ${MAX_FILE_BYTES}) continue;
    out[s.tool] = out[s.tool] || {};
    out[s.tool][s.file] = fs.readFileSync(p, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      out[s.tool] = out[s.tool] || {};
      out[s.tool][s.file] = null;
    }
  }
}
console.log(JSON.stringify(out));
`;

const WRITE_SCRIPT = `const fs = require("fs"), path = require("path"), H = process.env.HOME, out = [];
const P = JSON.parse(Buffer.from("__PAYLOAD__", "base64").toString("utf8"));
const MAX = ${MAX_FILE_BYTES};
const write = (p, text) => {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const t = p + ".sadbox-tmp";
  fs.writeFileSync(t, text, { mode: 0o600 });
  fs.renameSync(t, p);
};
for (const e of P.items) {
  const p = path.join(H, e.guest);
  let current = null;
  try {
    if (e.kind === "json-keys") {
      let cur = {};
      let exists = true;
      try {
        const st = fs.lstatSync(p);
        if (!st.isFile()) throw new Error("not a plain file");
        current = fs.readFileSync(p, "utf8");
        cur = JSON.parse(current);
        if (!cur || typeof cur !== "object" || Array.isArray(cur)) throw new Error("not a JSON object");
      } catch (err) {
        if (err && err.code === "ENOENT") { exists = false; current = null; }
        else throw err;
      }
      const before = JSON.stringify(cur);
      Object.assign(cur, e.data);
      if (exists && JSON.stringify(cur) === before) { out.push({ tool: e.tool, file: e.file, status: "current" }); continue; }
      write(p, JSON.stringify(cur, null, 2) + "\\n");
      out.push({ tool: e.tool, file: e.file, status: "written" });
    } else {
      try { current = fs.readFileSync(p, "utf8"); } catch {}
      if (current === e.data) { out.push({ tool: e.tool, file: e.file, status: "current" }); continue; }
      write(p, e.data);
      out.push({ tool: e.tool, file: e.file, status: "written" });
    }
  } catch (err) {
    out.push({
      tool: e.tool, file: e.file, error: String(err).slice(0, 200),
      current: typeof current === "string" && current.length <= MAX ? current : null,
    });
  }
}
console.log(JSON.stringify({ files: out }));
`;

async function runGuest(ref: string, script: string): Promise<any> {
  const r = await getDriver().execWithStdin(ref, `exec ${config.guestBun} run -`, enc(script), { timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  const line = r.stdout.trim().split("\n").pop() || "{}";
  return JSON.parse(line);
}

// ---- the store ---------------------------------------------------------------

interface SettingRow { tool: string; file: string; data: string; hash: string; from_project: string | null; captured_at: string }
interface Project { id: string; name: string }
const refOf = (p: Project) => `sadbox-${p.name}`;

function seen(projectId: string, tool: string, file: string): string | null {
  return db.query<{ hash: string }, [string, string, string]>(
    "SELECT hash FROM settings_seen WHERE project_id = ? AND tool = ? AND file = ?").get(projectId, tool, file)?.hash ?? null;
}
function setSeen(projectId: string, tool: string, file: string, hash: string) {
  db.query(`INSERT INTO settings_seen (project_id, tool, file, hash) VALUES (?, ?, ?, ?)
            ON CONFLICT(project_id, tool, file) DO UPDATE SET hash = excluded.hash`).run(projectId, tool, file, hash);
}

function storedRows(): SettingRow[] {
  return db.query<SettingRow, []>(
    "SELECT tool, file, data, hash, from_project, captured_at FROM agent_settings ORDER BY tool, file").all();
}

/** Look at a running VM's settings files: preferences changed there become
 *  the shared settings, so the next VM (or next Apply) uses them. */
export async function captureAgentSettings(p: Project): Promise<{ captured: string[] }> {
  const raw = await runGuest(refOf(p), READ_SCRIPT);
  const captured: string[] = [];
  for (const spot of SPOTS) {
    const text = raw?.[spot.tool]?.[spot.file];
    if (text === null) {
      const previous = seen(p.id, spot.tool, spot.file);
      if (previous == null) continue; // no file this VM was known to have
      const row = db.query<SettingRow, [string, string]>(
        "SELECT * FROM agent_settings WHERE tool = ? AND file = ?").get(spot.tool, spot.file);
      if (row && row.hash === previous) {
        db.query("DELETE FROM agent_settings WHERE tool = ? AND file = ?").run(spot.tool, spot.file);
        logEvent(p.id, "settings.remove", `${spot.tool} (${spot.file}) cleared by sadbox`);
      }
      db.query("DELETE FROM settings_seen WHERE project_id = ? AND tool = ? AND file = ?")
        .run(p.id, spot.tool, spot.file);
      continue;
    }
    if (typeof text !== "string") continue;
    const data = normalizeCaptured(spot, text);
    if (data == null) continue;
    const hash = hashOf(spot.tool, spot.file, data);
    if (seen(p.id, spot.tool, spot.file) === hash) continue; // as sadbox left it
    const row = db.query<SettingRow, [string, string]>(
      "SELECT * FROM agent_settings WHERE tool = ? AND file = ?").get(spot.tool, spot.file);
    if (!row || row.hash !== hash) {
      db.query(`INSERT INTO agent_settings (tool, file, data, hash, from_project, captured_at)
                VALUES (?, ?, ?, ?, ?, datetime('now'))
                ON CONFLICT(tool, file) DO UPDATE SET data = excluded.data, hash = excluded.hash,
                  from_project = excluded.from_project, captured_at = excluded.captured_at`)
        .run(spot.tool, spot.file, data, hash, p.name);
      logEvent(p.id, "settings.capture", `${spot.tool} (${spot.file}) kept by sadbox`);
      captured.push(`${spot.tool}:${spot.file}`);
    }
    setSeen(p.id, spot.tool, spot.file, hash);
  }
  return { captured };
}

/** Put the shared settings into a running VM. Returns the files written. */
export async function applyAgentSettings(p: Project): Promise<string[]> {
  const rows = storedRows();
  if (!rows.length) return [];
  const items: { tool: string; file: string; guest: string; kind: Spot["kind"]; data: unknown }[] = [];
  const hashes = new Map<string, { tool: string; file: string; hash: string }>();
  for (const row of rows) {
    const spot = SPOT_BY_TOOL_FILE.get(`${row.tool}/${row.file}`);
    if (!spot) continue;
    let data: unknown = row.data;
    if (spot.kind === "json-keys") {
      try { data = JSON.parse(row.data); } catch { continue; }
    }
    items.push({ tool: row.tool, file: row.file, guest: spot.guest, kind: spot.kind, data });
    hashes.set(`${row.tool}/${row.file}`, { tool: row.tool, file: row.file, hash: row.hash });
  }
  if (!items.length) return [];

  const payload = Buffer.from(JSON.stringify({ items })).toString("base64");
  const out = await runGuest(refOf(p), WRITE_SCRIPT.replace("__PAYLOAD__", payload));
  const wrote: string[] = [];
  const errors: string[] = [];
  for (const res of out.files ?? []) {
    const key = `${res.tool}/${res.file}`;
    if (res.error) {
      errors.push(`${key}: ${res.error}`);
      // Seed or keep the baseline from what the VM actually holds, so an old
      // value cannot be captured as the newest after a failed write.
      const spot = SPOT_BY_TOOL_FILE.get(key);
      if (spot && typeof res.current === "string") {
        const current = normalizeCaptured(spot, res.current);
        if (current != null) setSeen(p.id, spot.tool, spot.file, hashOf(spot.tool, spot.file, current));
      }
      continue;
    }
    const row = hashes.get(key);
    if (row) setSeen(p.id, row.tool, row.file, row.hash);
    if (res.status === "written") wrote.push(key);
  }
  if (errors.length) logEvent(p.id, "settings.apply.error", errors.join("; "));
  if (wrote.length) logEvent(p.id, "settings.apply", wrote.join(", "));
  return wrote;
}

/** Copy-in at create / rebuild / start: never fails the caller. */
export async function applyAgentSettingsQuietly(p: Project): Promise<void> {
  await applyAgentSettings(p).catch((e) => logEvent(p.id, "settings.apply.error", String(e)));
}

const runningProjects = () => db.query<Project, []>("SELECT id, name FROM projects WHERE state = 'running'").all();

/** "Apply settings to running VMs". */
export async function applySettingsToRunning(): Promise<{ project: string; wrote?: string[]; error?: string }[]> {
  const res = [];
  for (const p of runningProjects()) {
    try { res.push({ project: p.name, wrote: await applyAgentSettings(p) }); }
    catch (e) { res.push({ project: p.name, error: e instanceof Error ? e.message : String(e) }); }
  }
  return res;
}

/** Capture a VM's settings before it is stopped, rebuilt or destroyed. */
export async function captureAgentSettingsIfRunning(p: Project): Promise<void> {
  const info = await getDriver().inspect(refOf(p)).catch(() => null);
  if (info?.state !== "running") return;
  await captureAgentSettings(p).catch((e) => logEvent(p.id, "settings.capture.error", String(e)));
}

let ticking = false;
const lastStamp = new Map<string, string>();

/** A cheap stat of the preference files; unchanged means no Bun script runs in
 *  the VM. Production only: tests run the guest script against scratch homes. */
async function settingsStamp(ref: string): Promise<string | null> {
  if (process.env.NODE_ENV === "test") return null;
  const h = config.guestHome;
  const files = SPOTS.map((s) => `${h}/${s.guest}`);
  const script =
    `for f in ${files.map((f) => `'${f}'`).join(" ")}; do ` +
    `[ -e "$f" ] && printf '%s:%s;' "$f" "$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f")"; done; true`;
  const r = await getDriver().exec(ref, ["sh", "-c", script], { timeoutMs: 5_000 }).catch(() => null);
  return r?.exitCode === 0 ? r.stdout : null;
}

/** One pass over the running VMs (or just one, on create/start). */
export async function settingsTick(only?: string): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const all = runningProjects().filter((p) => !only || p.id === only);
    if (!all.length) return;
    const stamps = await Promise.all(all.map((p) => settingsStamp(refOf(p))));
    const stampOf = new Map(all.map((p, i) => [p.id, stamps[i]!]));
    const work = all.filter((p) => stampOf.get(p.id) == null || lastStamp.get(p.id) !== stampOf.get(p.id));
    let next = 0;
    const worker = async () => {
      for (;;) {
        const p = work[next++];
        if (!p) return;
        try {
          await captureAgentSettings(p);
          const stamp = stampOf.get(p.id);
          if (stamp != null) lastStamp.set(p.id, stamp);
        } catch {} // a VM that does not answer is looked at next time
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, work.length) }, worker));
  } finally { ticking = false; }
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** Capture changed settings every minute while VMs run. */
export function startSettingsLoop(): void {
  if (timer) return;
  const tick = () => {
    settingsTick().catch(() => {}).finally(() => { timer = setTimeout(tick, 60_000); });
  };
  timer = setTimeout(tick, 60_000);
}

// ---- for the Agents page -----------------------------------------------------

export interface AgentSettingsView {
  tool: string;
  files: string[];
  fromProject: string | null;
  capturedAt: string;
  bytes: number;
}

export function listAgentSettings(): AgentSettingsView[] {
  const views = new Map<string, AgentSettingsView>();
  for (const row of storedRows()) {
    let view = views.get(row.tool);
    if (!view) {
      view = { tool: row.tool, files: [], fromProject: row.from_project, capturedAt: row.captured_at, bytes: 0 };
      views.set(row.tool, view);
    }
    view.files.push(row.file);
    view.bytes += Buffer.byteLength(row.data);
    if (row.captured_at >= view.capturedAt) {
      view.capturedAt = row.captured_at;
      view.fromProject = row.from_project;
    }
  }
  return [...views.values()].sort((a, b) => SETTINGS_TOOLS.indexOf(a.tool as SettingsTool) - SETTINGS_TOOLS.indexOf(b.tool as SettingsTool));
}

/** Forget shared settings for one tool. */
export function forgetAgentSettings(tool: string): boolean {
  const had = !!db.query("SELECT 1 FROM agent_settings WHERE tool = ?").get(tool);
  db.query("DELETE FROM agent_settings WHERE tool = ?").run(tool);
  // Keep settings_seen: VMs that still hold the forgotten values must not
  // recapture them until a setting actually changes there.
  if (had) logEvent(null, "settings.forget", tool);
  return had;
}

/** A destroyed project's per-VM seen hashes go with it; shared settings stay. */
export function purgeProjectSettings(projectId: string): void {
  db.query("DELETE FROM settings_seen WHERE project_id = ?").run(projectId);
}
