// The agent conversations kept in a project's history store, as a read-only
// index (docs/research/19). The picker lists them; opening one selects (or
// creates) a tmux window in the project's VM and runs the tool's resume
// command there. Nothing here writes the stores: the agents own them.
import { Database } from "bun:sqlite";
import { createHash } from "crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, rmSync, unlinkSync } from "fs";
import { join, sep } from "path";
import { config } from "../config";
import { historyKeyOf, historyRoot, HISTORY_TOOLS, type HistoryOwner, type HistoryTool } from "./history";

export interface AgentSession {
  tool: HistoryTool;
  id: string;
  title: string;
  /** Guest path the resume command runs in (always under the guest home). */
  cwd: string;
  /** When the transcript last changed (ISO). */
  updatedAt: string;
}

export interface AgentSessionIndex {
  sessions: AgentSession[];
  /** The project's display name (the terminal tab uses it). */
  projectName: string;
  /** The store folder read: a project id, or a pre-v0.9 name. */
  storeKey: string;
  legacy: boolean;
}

/** How many conversations the picker shows (newest first). */
const MAX_SESSIONS = 40;
const STORE_KEY = /^[a-z0-9][a-z0-9-]*$/;
const isTool = (v: unknown): v is HistoryTool => typeof v === "string" && (HISTORY_TOOLS as readonly string[]).includes(v);
/** How much of a transcript to read for its header/title. */
const HEAD_BYTES = 96 * 1024;
/** A session id must be safe to put on a command line and in a tmux target. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESUME_FLAG: Record<HistoryTool, string> = { claude: "-r", omp: "--resume", opencode: "-s" };

/** A guest path a resumed agent may run in: under the guest home, no `..`. */
export function guestCwd(v: unknown): string {
  const fallback = config.guestWorkdir;
  if (typeof v !== "string" || !v.startsWith("/") || v.includes("\0")) return fallback;
  if (v.split("/").includes("..")) return fallback;
  if (v !== config.guestHome && !v.startsWith(`${config.guestHome}/`)) return fallback;
  return v;
}

function cleanTitle(v: unknown): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Text out of a message content: a string, or an array of text blocks. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => {
    if (typeof c === "string") return c;
    if (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string") return (c as { text: string }).text;
    return "";
  }).join(" ");
}

function inside(rootReal: string, path: string): boolean {
  try {
    const real = realpathSync(path);
    return real === rootReal || real.startsWith(rootReal + sep);
  } catch { return false; }
}

function rootRealOf(root: string): string | null {
  try { return realpathSync(root); } catch { return null; }
}

function plainFileWithin(root: string, path: string): boolean {
  const rootReal = rootRealOf(root);
  if (!rootReal) return false;
  try { return lstatSync(path).isFile() && inside(rootReal, path); } catch { return false; }
}

function dirWithin(root: string, dir: string): boolean {
  const rootReal = rootRealOf(root);
  if (!rootReal) return false;
  try { return lstatSync(dir).isDirectory() && inside(rootReal, dir); } catch { return false; }
}

/** The first bytes of a file as text. A partial last line is ignored by the
 *  JSONL parser, and a title always comes from the first lines. */
function head(path: string): string {
  let fd: number | null = null;
  try {
    // A transcript is written by the VM; never follow a link at the final
    // component, and only read an ordinary file.
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return "";
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch { return ""; }
  finally { if (fd != null) try { closeSync(fd); } catch {} }
}

function jsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* a partial last line, or a huge one */ }
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object";

interface FileInfo { path: string; mtime: Date }
function filesIn(dir: string): FileInfo[] {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out: FileInfo[] = [];
  for (const e of entries) {
    if (!e.isFile()) continue; // only plain files: the store is written by a VM
    const path = join(dir, e.name);
    try {
      const st = lstatSync(path);
      if (st.isFile()) out.push({ path, mtime: st.mtime });
    } catch {}
  }
  return out;
}
const newestFirst = (a: FileInfo, b: FileInfo) => b.mtime.getTime() - a.mtime.getTime();
function dirsIn(dir: string, root: string): string[] {
  if (!dirWithin(root, dir)) return [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const child = join(dir, e.name);
    if (dirWithin(root, child)) out.push(child);
  }
  return out;
}

function session(tool: HistoryTool, id: string, title: string, cwd: unknown, at: Date): AgentSession | null {
  if (!SAFE_ID.test(id)) return null;
  const name = cleanTitle(title);
  return {
    tool, id,
    title: name || `${tool} session`,
    cwd: guestCwd(cwd),
    updatedAt: at.toISOString(),
  };
}

/** Claude Code: projects/<cwd-slug>/<session-uuid>.jsonl, with a header line
 *  carrying cwd/sessionId and the first user turn soon after. */
function claudeSessions(root: string): AgentSession[] {
  const out: AgentSession[] = [];
  for (const bucket of dirsIn(join(root, "claude", "projects"), root)) {
    for (const f of filesIn(bucket).filter((f) => f.path.endsWith(".jsonl")).sort(newestFirst)) {
      const id = f.path.slice(f.path.lastIndexOf("/") + 1, -".jsonl".length);
      if (!SAFE_ID.test(id)) continue;
      let cwd: unknown, summary = "", first = "";
      for (const line of jsonLines(head(f.path))) {
        if (!isObj(line)) continue;
        if (cwd === undefined && typeof line.cwd === "string") cwd = line.cwd;
        if (!summary && line.type === "summary" && typeof line.summary === "string") summary = line.summary;
        if (!first && line.type === "user" && !line.isMeta && isObj(line.message) && line.message.role === "user") {
          first = textOf(line.message.content);
        }
      }
      const s = session("claude", id, summary || first, cwd, f.mtime);
      if (s) out.push(s);
    }
  }
  return out;
}

/** omp: sessions/<encoded-cwd>/<timestamp>_<id>.jsonl, with a fixed title slot
 *  first and the session header right after it. */
function ompSessions(root: string): AgentSession[] {
  const out: AgentSession[] = [];
  for (const bucket of dirsIn(join(root, "omp", "sessions"), root)) {
    for (const f of filesIn(bucket).filter((f) => f.path.endsWith(".jsonl")).sort(newestFirst)) {
      const base = f.path.slice(f.path.lastIndexOf("/") + 1, -".jsonl".length);
      const fileId = base.includes("_") ? base.slice(base.lastIndexOf("_") + 1) : base;
      let id = fileId, headerId = "", cwd: unknown, slotTitle = "", headerTitle = "", first = "";
      for (const line of jsonLines(head(f.path))) {
        if (!isObj(line)) continue;
        if (line.type === "title" && typeof line.title === "string") slotTitle ||= line.title;
        if (line.type === "session") {
          if (typeof line.id === "string") headerId = line.id;
          if (typeof line.cwd === "string") cwd = line.cwd;
          if (typeof line.title === "string") headerTitle ||= line.title;
        }
        if (!first) {
          const role = line.message?.role ?? line.role;
          if (role === "user" && line.type !== "session") first = textOf(line.message?.content ?? line.content);
        }
      }
      // the file's id suffix is the resumable key; a header id is a fallback
      if (!SAFE_ID.test(id) && SAFE_ID.test(headerId)) id = headerId;
      const s = session("omp", id, slotTitle || headerTitle || first, cwd, f.mtime);
      if (s) out.push(s);
    }
  }
  return out;
}

/** opencode: sessions in the project's opencode.db, one row per conversation
 *  with the directory it was started in. Read-only; a locked or older database
 *  simply yields no sessions. */
function opencodeSessions(root: string): AgentSession[] {
  const path = join(root, "opencode", "db", "opencode.db");
  if (!plainFileWithin(root, path)) return [];
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 1000");
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(session)").all().map((c) => c.name);
    if (!cols.includes("id")) return [];
    const where = [cols.includes("parent_id") ? "parent_id IS NULL" : "", cols.includes("time_archived") ? "time_archived IS NULL" : ""]
      .filter(Boolean).join(" AND ");
    const rows = db.query<{ id: string; title: string | null; directory: string | null; time_updated: number | null }, []>(
      `SELECT id, title, ${cols.includes("directory") ? "directory" : "NULL AS directory"},
              ${cols.includes("time_updated") ? "time_updated" : "NULL AS time_updated"}
         FROM session ${where ? `WHERE ${where}` : ""}
        ORDER BY ${cols.includes("time_updated") ? "time_updated" : "rowid"} DESC LIMIT ${MAX_SESSIONS}`,
    ).all();
    const out: AgentSession[] = [];
    for (const r of rows) {
      const at = typeof r.time_updated === "number" && Number.isFinite(r.time_updated) ? new Date(r.time_updated) : new Date();
      const s = session("opencode", r.id, r.title ?? "", r.directory, at);
      if (s) out.push(s);
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

/** The project's conversations, newest first. Reads only that project's store:
 *  there is no path here from a project id to another project's folder. */
export function listAgentSessions(p: HistoryOwner): AgentSessionIndex {
  const key = historyKeyOf(p);
  const root = join(historyRoot(), key);
  // a history key is an 8-hex id or a legacy project name; never a path
  if (!STORE_KEY.test(key)) return { sessions: [], projectName: p.name, storeKey: key, legacy: true };
  const all = [...claudeSessions(root), ...ompSessions(root), ...opencodeSessions(root)];
  // the same id twice (a re-created file) keeps the newest reading
  const seen = new Set<string>();
  const sessions = all
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .filter((s) => {
      const k = `${s.tool}:${s.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, MAX_SESSIONS);
  return { sessions, projectName: p.name, storeKey: key, legacy: key !== p.id };
}

/** A stable, target-safe window name for one conversation. A hash keeps two
 *  ids that share a prefix apart, and no `:`/`.` can split the tmux target. */
export function sessionWindowName(tool: HistoryTool, id: string): string {
  return `agent-${tool}-${createHash("sha256").update(id).digest("hex").slice(0, 10)}`;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The command typed into the pane. Fixed flags; the id is validated and
 *  single-quoted, so nothing from a transcript can become a shell word. */
export function resumeCommand(tool: HistoryTool, id: string): string {
  return `${tool} ${RESUME_FLAG[tool]} ${shq(id)}`;
}

// ---- deleting one conversation ----------------------------------------------

/** Remove a Claude conversation: its transcript under every cwd bucket, and
 *  the file history `/rewind` uses for it. Links are never followed. */
function deleteClaude(root: string, id: string): void {
  const projects = join(root, "claude", "projects");
  for (const bucket of dirsIn(projects, root)) {
    const file = join(bucket, `${id}.jsonl`);
    try { if (lstatSync(file).isFile()) unlinkSync(file); } catch {}
    // tool-results and subagent transcripts live in a sibling session folder
    const artifacts = join(bucket, id);
    try { if (lstatSync(artifacts).isDirectory()) rmSync(artifacts, { recursive: true, force: true }); } catch {}
  }
  const history = join(root, "claude", "file-history", id);
  try { if (lstatSync(history).isDirectory()) rmSync(history, { recursive: true, force: true }); } catch {}
}

/** Remove an omp conversation: the JSONL file whose id suffix is this id. Its
 *  title index in history.db is left alone; omp ignores an entry with no file. */
function deleteOmp(root: string, id: string): void {
  for (const bucket of dirsIn(join(root, "omp", "sessions"), root)) {
    for (const e of readdirSync(bucket, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      const base = e.name.slice(0, -".jsonl".length);
      const fileId = base.includes("_") ? base.slice(base.lastIndexOf("_") + 1) : base;
      if (fileId !== id) continue;
      const file = join(bucket, e.name);
      try { unlinkSync(file); } catch {}
      // omp keeps a session's artifacts in a sibling directory named after the
      // transcript without the .jsonl extension
      const artifacts = file.slice(0, -".jsonl".length);
      try { if (lstatSync(artifacts).isDirectory()) rmSync(artifacts, { recursive: true, force: true }); } catch {}
    }
  }
}

/** Remove an opencode conversation and everything SQLite cascades from it
 *  (messages, parts, todos, share rows). */
function deleteOpencode(root: string, id: string): void {
  const path = join(root, "opencode", "db", "opencode.db");
  let st;
  try { st = lstatSync(path); } catch { return; }
  if (!st.isFile() || !plainFileWithin(root, path)) throw new Error("opencode's database is not a plain file — refusing to delete from it");
  let db: Database | null = null;
  try {
    db = new Database(path);
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA foreign_keys = ON");
    const tables = new Set(db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    db.transaction(() => {
      if (tables.has("session")) db!.run("DELETE FROM session WHERE id = ?", [id]);
      if (tables.has("session_v2")) db!.run("DELETE FROM session_v2 WHERE id = ?", [id]);
    })();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/locked|busy/i.test(msg)) throw new Error("opencode is using this database — close opencode in the VM and try again");
    throw e;
  } finally {
    try { db?.close(); } catch {}
  }
}

/** Delete one saved conversation from a project's own store. Only an id the
 *  project's index lists is accepted, so no path or other project is reachable.
 *  A live agent's file is removed too; the caller warns the user. */
export function deleteAgentSession(p: HistoryOwner, tool: unknown, sessionId: unknown): { ok: true } {
  if (!isTool(tool)) throw new Error("not an agent tool");
  if (typeof sessionId !== "string" || !SAFE_ID.test(sessionId)) throw new Error("not a session id");
  const key = historyKeyOf(p);
  if (!STORE_KEY.test(key)) throw new Error("this project has no history store");
  const found = listAgentSessions(p).sessions.find((s) => s.tool === tool && s.id === sessionId);
  if (!found) throw new Error("session not found in this project's history");
  const root = join(historyRoot(), key);
  if (tool === "claude") deleteClaude(root, sessionId);
  else if (tool === "omp") deleteOmp(root, sessionId);
  else deleteOpencode(root, sessionId);
  return { ok: true };
}
