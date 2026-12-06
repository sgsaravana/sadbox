// Agent conversation history kept by the supervisor, per project id
// (docs/research/13, docs/research/19). Each project's store is a host folder,
// ~/.sadbox/agents/history/<project-id>/<tool>/…, mounted into its VM when it
// is created. The store belongs to exactly one project row, so it can only
// ever be mounted into that project's VM: a new project — even one with the
// same name — gets its own folder. One VM per project id exists at a time, so
// every store has a single writer and the SQLite in it stays safe.
//
// A row from before this keying (v0.8 and earlier) owns its old
// ~/.sadbox/agents/history/<project-name>/ until its next Rebuild or Destroy:
// renaming it under a running VM would break the mounts its backend recorded
// at create. adoptHistory() moves it to the id after the VM is gone.
//
// A VM cannot mount anything itself (no mount rights in the guest), so the
// mounts are fixed when it is created:
//   - folders, and Claude's history.jsonl (which Claude opens O_NOFOLLOW, so a
//     symlink would break it), are mounted straight onto the tool's own path;
//   - SQLite files (omp, opencode) are symlinked into a mounted folder, so
//     their -wal / -shm files land in the store beside them (SQLite follows
//     the link; checked in a VM, 2026-11-04).
//
// A VM from before this has its history on its own disk: the first Rebuild
// (or a Destroy) copies it out into the store first (A3).
import { lstatSync, mkdirSync, readdirSync, writeFileSync, appendFileSync, copyFileSync, renameSync, rmSync, existsSync, readFileSync } from "fs";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { config } from "../config";
import { db } from "../db";
import { getDriver } from "../driver";
import { LONG_TASK_MS } from "../driver/types";

export const HISTORY_TOOLS = ["claude", "omp", "opencode"] as const;
export type HistoryTool = (typeof HISTORY_TOOLS)[number];

/** The part of a project row the history store is keyed by. Structural, so
 *  this module does not import core/projects.ts (which imports it). */
export interface HistoryOwner {
  id: string;
  name: string;
  /** The store folder: NULL = this project's id (new rows); a project name for
   *  a row created before history was keyed by id, until it is rebuilt. */
  history_key: string | null;
}

/** The folder this project's history lives in. */
export const historyKeyOf = (p: HistoryOwner): string => p.history_key || p.id;

interface Spot {
  tool: HistoryTool;
  /** Where the tool keeps it, under the VM user's home. */
  guest: string;
  /** Where it is kept in the project's store. */
  store: string;
  kind: "dir" | "file" | "sqlite";
}

// Seen in a VM, 2026-11-03/04 (research/13, "Where each tool keeps things").
// Logins sit next to these (.credentials.json, agent.db, auth.json) and are
// deliberately left out — they are step 6's business.
const SPOTS: Spot[] = [
  { tool: "claude", guest: ".claude/projects", store: "claude/projects", kind: "dir" },         // transcripts, per cwd
  { tool: "claude", guest: ".claude/file-history", store: "claude/file-history", kind: "dir" }, // what /rewind restores
  { tool: "claude", guest: ".claude/history.jsonl", store: "claude/history.jsonl", kind: "file" }, // prompt history
  { tool: "omp", guest: ".omp/agent/sessions", store: "omp/sessions", kind: "dir" },
  { tool: "omp", guest: ".omp/agent/history.db", store: "omp/db/history.db", kind: "sqlite" },
  { tool: "opencode", guest: ".local/share/opencode/opencode.db", store: "opencode/db/opencode.db", kind: "sqlite" },
  { tool: "opencode", guest: ".local/share/opencode/snapshot", store: "opencode/snapshot", kind: "dir" },
];
const SQLITE_SIDES = ["", "-wal", "-shm"];
/** Where a tool's folder of SQLite files is mounted in the VM. */
const sqliteMount = (tool: HistoryTool) => `${config.guestHome}/.sadbox/history/${tool}`;

export const historyRoot = () => join(config.dataDir, "agents", "history");

/** A store folder name: a project id (8 hex chars), or a legacy project name. */
const STORE_KEY = /^[a-z0-9][a-z0-9-]*$/;

function storeDir(key: string): string {
  if (!STORE_KEY.test(key)) throw new Error(`not a project id or name: ${key}`);
  return join(historyRoot(), key);
}

/** A marker at the store root (never mounted: only its tool folders are) that
 *  names the one project the store belongs to. A folder copied or renamed into
 *  another project's place is refused instead of mounted. */
const MARKER = ".sadbox-history.json";
interface Marker { version: 1; projectId: string; projectName: string }
const markerPath = (root: string) => join(root, MARKER);

function readMarker(root: string): Marker | null {
  let raw: string;
  try { raw = readFileSync(markerPath(root), "utf8"); } catch { return null; }
  let m: Partial<Marker>;
  try { m = JSON.parse(raw) as Partial<Marker>; } catch {
    throw new Error(`agent history store: ${markerPath(root)} is not valid JSON — remove it and try again`);
  }
  if (m?.version !== 1 || typeof m.projectId !== "string" || typeof m.projectName !== "string") {
    throw new Error(`agent history store: ${markerPath(root)} is not a history marker — remove it and try again`);
  }
  return m as Marker;
}

/** Write (or verify) the store's marker. Throws if the folder belongs to a
 *  different project — the one case that must never be mounted. */
function writeMarker(root: string, p: HistoryOwner): void {
  const path = markerPath(root);
  let st;
  try { st = lstatSync(path); } catch {}
  if (st && !st.isFile()) {
    throw new Error(`agent history store: ${path} is not a plain file — remove it and try again`);
  }
  if (st) {
    const cur = readMarker(root)!;
    if (cur.projectId !== p.id) {
      throw new Error(`agent history store: ${root} belongs to project ${cur.projectId}, not ${p.id} — refusing to mount it`);
    }
    if (cur.projectName === p.name) return;
  }
  writeFileSync(path, `${JSON.stringify({ version: 1, projectId: p.id, projectName: p.name })}\n`, { mode: 0o600 });
}

/** A path in the store must be exactly what is expected — never a symlink.
 *  The store is written by a VM; a symlink planted there (or carried in by a
 *  copy-out) and then used as a mount source would hand the VM that part of
 *  this machine. */
function ensure(path: string, kind: "dir" | "file") {
  let st;
  try { st = lstatSync(path); } catch {
    if (kind === "dir") mkdirSync(path); else writeFileSync(path, "");
    return;
  }
  if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
    throw new Error(`agent history store: ${path} is not a plain ${kind === "dir" ? "folder" : "file"} — remove it and try again`);
  }
}
function ensureTree(path: string) {
  // every folder from the data dir down, checked one at a time
  const parts = path.slice(config.dataDir.length).split("/").filter(Boolean);
  mkdirSync(config.dataDir, { recursive: true });
  let at = config.dataDir;
  for (const part of parts) ensure(at = join(at, part), "dir");
}

const pathExists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

/** A new (id-keyed) store must carry its marker. A folder that already exists
 *  without one is a pre-v0.9 name-keyed store that happens to share the id (a
 *  user could name a project like its 8 hex chars) — refuse it rather than
 *  mount another project's conversations. */
function requireOwned(root: string, p: HistoryOwner, existed: boolean): void {
  if (!existed || p.history_key) return;
  if (readMarker(root) !== null) return;
  // an empty folder is what a first prepare leaves if it is interrupted before
  // the marker; one with content is someone else's (name-keyed) store
  let empty = false;
  try { empty = readdirSync(root).length === 0; } catch {}
  if (!empty) {
    throw new Error(`agent history store: ${root} exists without a marker — refusing to mount it; it may belong to an older project`);
  }
}

export interface Mount { host: string; guest: string }

/** Make the project's store (if new) and return what to mount into its VM. */
export function prepareHistory(p: HistoryOwner): Mount[] {
  const root = storeDir(historyKeyOf(p));
  const existed = pathExists(root);
  ensureTree(root);
  requireOwned(root, p, existed);
  writeMarker(root, p);
  const mounts: Mount[] = [];
  const sqliteDirs = new Set<HistoryTool>();
  for (const s of SPOTS) {
    if (s.kind === "sqlite") {
      ensureTree(join(root, dirname(s.store)));
      if (!sqliteDirs.has(s.tool)) mounts.push({ host: join(root, dirname(s.store)), guest: sqliteMount(s.tool) });
      sqliteDirs.add(s.tool);
      continue;
    }
    ensureTree(join(root, dirname(s.store)));
    ensure(join(root, s.store), s.kind);
    mounts.push({ host: join(root, s.store), guest: `${config.guestHome}/${s.guest}` });
  }
  return mounts;
}

/** The two guest snippets linkHistory runs: ownership of the folders the
 *  runtime made for the mount points (as root), and the SQLite links. They are
 *  exported so a create can fold them into one provisioning script (S-03). */
export function historyOwnScript(): string {
  const h = config.guestHome;
  const parents = new Set<string>();
  const mountPoints = [...SPOTS.filter((s) => s.kind !== "sqlite").map((s) => `${h}/${s.guest}`), ...HISTORY_TOOLS.map(sqliteMount)];
  for (const m of mountPoints) for (let d = dirname(m); d.startsWith(`${h}/`); d = dirname(d)) parents.add(d);
  return `for d in ${[...parents].sort().map(q).join(" ")}; do [ -d "$d" ] && [ ! -L "$d" ] && chown ${config.guestUser}:${config.guestUser} "$d"; done; true`;
}

export function historyLinkScript(): string {
  const h = config.guestHome;
  return SPOTS.filter((s) => s.kind === "sqlite").map((s) =>
    `mkdir -p ${q(dirname(`${h}/${s.guest}`))} && ln -sfn ${q(`${sqliteMount(s.tool)}/${s.store.split("/").pop()}`)} ${q(`${h}/${s.guest}`)}`).join(" && ");
}

/** After the VM is created: hand the folders the runtime made for the mount
 *  points to the VM user (it makes them root-owned), and link the SQLite files
 *  into their mounted folder. */
export async function linkHistory(ref: string): Promise<void> {
  const own = await getDriver().exec(ref, ["sh", "-c", historyOwnScript()], { user: "root" });
  if (own.exitCode !== 0) throw new Error(`agent history: could not prepare the VM's folders: ${own.stderr.trim()}`);
  const ln = await getDriver().exec(ref, ["sh", "-c", historyLinkScript()]);
  if (ln.exitCode !== 0) throw new Error(`agent history: could not link the SQLite files: ${ln.stderr.trim()}`);
}

/** Copy a VM's history from its own disk into the store: for a VM created
 *  before history was mounted, before it is destroyed. The VM must be running.
 *  Its agents are stopped first (tmux ends), so no SQLite file is mid-write.
 *  What is in the store already is kept; the VM's copy of a file wins, and
 *  Claude's prompt history is appended. Returns how many files were copied.
 *  Always writes to the project's id: this is the copy-out that brings an
 *  older VM forward, not a name-keyed store. */
export async function copyOutHistory(p: HistoryOwner, ref: string): Promise<number> {
  const root = storeDir(p.id);
  const paths = SPOTS.flatMap((s) => s.kind === "sqlite" ? SQLITE_SIDES.map((x) => s.guest + x) : [s.guest]);
  const driver = getDriver();
  await driver.exec(ref, ["tmux", "kill-server"]).catch(() => {}); // the agents with it
  // only what is really there and not a link — a link would be stored as one
  const r = await driver.execCaptureBytes(ref,
    `cd ${q(config.guestHome)} && set -- && for f in ${paths.map(q).join(" ")}; do ` +
    `[ -e "$f" ] && [ ! -L "$f" ] && set -- "$@" "$f"; done; ` +
    `if [ $# -gt 0 ]; then tar -cf - "$@"; fi`,
    { timeoutMs: LONG_TASK_MS });
  if (r.exitCode !== 0) throw new Error(`could not read the VM's agent history (exit ${r.exitCode})`);
  if (!r.stdout.length) return 0;

  const tmp = await mkdtemp(join(tmpdir(), "sadbox-history-"));
  try {
    await writeFile(join(tmp, "h.tar"), r.stdout);
    mkdirSync(join(tmp, "x"));
    // bsdtar refuses absolute paths, `..` and extracting through a symlink by default
    const x = Bun.spawnSync(["tar", "-xf", join(tmp, "h.tar"), "-C", join(tmp, "x")], { stderr: "pipe" });
    if (x.exitCode !== 0) throw new Error(`could not unpack the VM's agent history: ${x.stderr.toString().trim()}`);
    const existed = pathExists(root);
    ensureTree(root);
    requireOwned(root, p, existed);
    writeMarker(root, p);
    let copied = 0;
    for (const s of SPOTS) {
      const from = join(tmp, "x", s.guest);
      const to = join(root, s.store);
      ensureTree(dirname(to));
      if (s.kind === "dir") {
        if (isDir(from)) { ensure(to, "dir"); copied += copyTree(from, to); }
      } else if (s.kind === "file") {
        if (!isFile(from)) continue;
        ensure(to, "file");
        const had = readFileSync(to);
        const add = readFileSync(from);
        // the VM's lines after whatever the store already had
        if (had.length && !had.equals(add)) appendFileSync(to, (had.at(-1) === 0x0a ? "" : "\n") + add.toString("utf8"));
        else writeFileSync(to, add);
        copied++;
      } else if (isFile(from)) {
        // a database and its -wal / -shm belong together: replace the set
        for (const side of SQLITE_SIDES) rmSync(to + side, { force: true });
        for (const side of SQLITE_SIDES) if (isFile(from + side)) { copyFileSync(from + side, to + side); copied++; }
      }
    }
    forgetHistorySizes(p.id);
    return copied;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

const isDir = (p: string) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
const isFile = (p: string) => { try { return lstatSync(p).isFile(); } catch { return false; } };

/** Plain files and folders only — links and anything else are left behind. */
function copyTree(from: string, to: string): number {
  let n = 0;
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const a = join(from, e.name), b = join(to, e.name);
    if (e.isDirectory()) {
      if (existsSync(b) && !isDir(b)) rmSync(b, { recursive: true, force: true });
      ensure(b, "dir");
      n += copyTree(a, b);
    } else if (e.isFile()) {
      if (existsSync(b) && !isFile(b)) rmSync(b, { recursive: true, force: true });
      copyFileSync(a, b);
      n++;
    }
  }
  return n;
}

/** Copy what the target does not have yet, never overwriting it. Used when a
 *  legacy name-keyed store and an id-keyed one both exist (a half-finished
 *  earlier migration): nothing already in the id store is replaced. */
function mergeMissing(from: string, to: string): number {
  let n = 0;
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.name === MARKER) continue;
    const a = join(from, e.name), b = join(to, e.name);
    if (e.isDirectory()) {
      if (!existsSync(b)) { ensure(b, "dir"); n += copyTree(a, b); }
      else if (isDir(b)) n += mergeMissing(a, b);
    } else if (e.isFile() && !existsSync(b)) {
      copyFileSync(a, b);
      n++;
    }
  }
  return n;
}

/** Move a pre-v0.9 name-keyed store to its project's id, now that the VM that
 *  had it mounted is gone. Idempotent; the caller logs the result. The row's
 *  history_key is cleared in every case so the next create mounts the id. If
 *  both folders exist, the id store wins and only missing files are merged. */
export interface AdoptResult { moved: boolean; reason?: string }
export function adoptHistory(p: HistoryOwner): AdoptResult {
  const key = p.history_key;
  if (!key || key === p.id) return { moved: false };
  const from = storeDir(key);
  const to = storeDir(p.id);
  const clear = () => db.query("UPDATE projects SET history_key = NULL WHERE id = ?").run(p.id);
  if (!isDir(from)) { clear(); return { moved: false, reason: "no legacy folder" }; }
  if (isDir(to)) {
    // only merge into a store that already proves it is this project's; leave
    // the legacy key in place otherwise, so this VM keeps its own history
    let marker: Marker | null = null;
    try { marker = readMarker(to); } catch (e) { return { moved: false, reason: `the id store is not usable: ${e instanceof Error ? e.message : e}` }; }
    if (!marker || marker.projectId !== p.id) {
      return { moved: false, reason: "the id store exists without this project's marker — left the legacy store alone" };
    }
    const n = mergeMissing(from, to);
    writeMarker(to, { id: p.id, name: p.name, history_key: null });
    clear();
    forgetHistorySizes();
    return { moved: false, reason: `both folders existed — ${n} file(s) merged into the id store` };
  }
  renameSync(from, to);
  writeMarker(to, { id: p.id, name: p.name, history_key: null });
  clear();
  forgetHistorySizes();
  return { moved: true };
}

function sizeOf(path: string): { bytes: number; latest: number } {
  let bytes = 0, latest = 0;
  const walk = (p: string) => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    latest = Math.max(latest, st.mtimeMs);
    if (st.isDirectory()) { for (const e of readdirSync(p)) walk(join(p, e)); }
    else if (st.isFile()) bytes += st.size;
  };
  walk(path);
  return { bytes, latest };
}

export interface HistoryView {
  /** The store folder name: a project id, or a legacy project name. */
  key: string;
  /** The project row it belongs to, when there is one. */
  projectId: string | null;
  /** The project's name (or the folder name for an orphan). */
  name: string;
  /** True when the folder is not a project id (pre-v0.9, moves on rebuild). */
  legacy: boolean;
  bytes: number;
  /** When anything in it last changed (ISO), or null when empty. */
  updatedAt: string | null;
  tools: { tool: HistoryTool; bytes: number }[];
}

const sizes = new Map<string, { at: number; view: HistoryView | null }>();
const SIZES_TTL_MS = 15_000;

/** The store changed under us (a copy-out, a delete): the next look measures. */
export function forgetHistorySizes(key?: string): void {
  if (key == null) sizes.clear(); else sizes.delete(key);
}

function measureHistory(key: string, projectId: string | null, name: string, legacy: boolean): HistoryView | null {
  const root = storeDir(key);
  if (!isDir(root)) return null;
  try {
    const marker = readMarker(root);
    // a store tagged for another project is never shown as this one's, and a
    // folder renamed away from its own id is not shown at all
    if (marker && projectId && marker.projectId !== projectId) return null;
    if (marker && !projectId && marker.projectId !== key) return null;
    // an id-keyed store must carry its marker; without one it is an older
    // name-keyed folder that happens to share the id — never this project's
    if (!marker && projectId && key === projectId) return null;
  } catch { return null; }
  let latest = 0;
  const tools = HISTORY_TOOLS.map((tool) => {
    const s = sizeOf(join(root, tool));
    if (s.bytes) latest = Math.max(latest, s.latest);
    return { tool, bytes: s.bytes };
  }).filter((t) => t.bytes > 0);
  const bytes = tools.reduce((a, t) => a + t.bytes, 0);
  if (!bytes) return null;
  return { key, projectId, name, legacy, bytes, updatedAt: new Date(latest).toISOString(), tools };
}

export function historyOf(p: HistoryOwner): HistoryView | null {
  const key = historyKeyOf(p);
  // a walk of every tool folder on every create/Agents load is wasted work;
  // tests write files directly, so they always measure
  const cached = process.env.NODE_ENV !== "test" ? sizes.get(key) : undefined;
  if (cached && Date.now() - cached.at < SIZES_TTL_MS) return cached.view;
  const view = measureHistory(key, p.id, p.name, key !== p.id);
  if (process.env.NODE_ENV !== "test") sizes.set(key, { at: Date.now(), view });
  return view;
}

/** The stores there are, with their size — empty ones count as none. A folder
 *  is matched to a project by id first, then by a pre-v0.9 history_key; any
 *  other folder (an orphan from a deleted row) is listed by its name so it can
 *  be seen and deleted, and is never mounted by any project. */
export function listHistory(): HistoryView[] {
  let keys: string[] = [];
  try { keys = readdirSync(historyRoot(), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch {}
  const rows = db.query<{ id: string; name: string; history_key: string | null }, []>(
    "SELECT id, name, history_key FROM projects").all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byLegacyKey = new Map<string, { id: string; name: string }>();
  for (const r of rows) if (r.history_key) byLegacyKey.set(r.history_key, r);
  const out: HistoryView[] = [];
  for (const key of keys) {
    if (!STORE_KEY.test(key)) continue;
    const row = byId.get(key);
    if (row) {
      const view = measureHistory(key, row.id, row.name, false);
      if (view) out.push(view);
      continue;
    }
    const legacy = byLegacyKey.get(key);
    if (legacy) {
      const view = measureHistory(key, legacy.id, legacy.name, true);
      if (view) out.push(view);
      continue;
    }
    const orphan = measureHistory(key, null, key, true);
    if (orphan) out.push(orphan);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

/** The store keys a live project has mounted (or will mount on its next
 *  create): its history_key if it has one, otherwise its id. */
export function liveHistoryKeys(): string[] {
  return db.query<{ id: string; history_key: string | null }, []>(
    "SELECT id, history_key FROM projects WHERE state != 'destroyed'").all()
    .map((r) => r.history_key || r.id);
}

function q(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Delete a stored history by its folder key — not while a live project has
 *  it mounted. */
export function deleteHistory(key: string, liveKeys: string[]): void {
  const root = storeDir(key);
  if (liveKeys.includes(key)) throw new Error("a live project has this history mounted — destroy it first");
  if (!isDir(root)) throw new Error(`no agent history kept for ${key}`);
  rmSync(root, { recursive: true, force: true }); // does not follow links
  forgetHistorySizes(key);
}
