// The agent conversations kept in a project's history store, as a read-only
// index (docs/research/19). The picker lists them; opening one selects (or
// creates) a tmux window in the project's VM and runs the tool's resume
// command there. Nothing here writes the stores: the agents own them.
import { Database } from "bun:sqlite";
import { createHash } from "crypto";
import { closeSync, openSync, readdirSync, readSync, statSync } from "fs";
import { join } from "path";
import { config } from "../config";
import { getDriver } from "../driver";
import { historyKeyOf, historyRoot, HISTORY_TOOLS, type HistoryOwner, type HistoryTool } from "./history";
import { getProject, refFor, startProject } from "./projects";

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
/** How much of a transcript to read for its header/title. */
const HEAD_BYTES = 96 * 1024;
/** A session id must be safe to put on a command line and in a tmux target. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESUME_FLAG: Record<HistoryTool, string> = { claude: "-r", omp: "--resume", opencode: "-s" };

const isTool = (v: unknown): v is HistoryTool => typeof v === "string" && (HISTORY_TOOLS as readonly string[]).includes(v);

/** A guest path a resumed agent may run in: under the guest home, no `..`. */
function guestCwd(v: unknown): string {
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

/** The first bytes of a file as text. A partial last line is ignored by the
 *  JSONL parser, and a title always comes from the first lines. */
function head(path: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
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
    try { out.push({ path, mtime: statSync(path).mtime }); } catch {}
  }
  return out;
}
const newestFirst = (a: FileInfo, b: FileInfo) => b.mtime.getTime() - a.mtime.getTime();
function dirsIn(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)); }
  catch { return []; }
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
  for (const bucket of dirsIn(join(root, "claude", "projects"))) {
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
  for (const bucket of dirsIn(join(root, "omp", "sessions"))) {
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
  if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) return { sessions: [], projectName: p.name, storeKey: key, legacy: true };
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

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const tmuxTarget = (window: string) => `${config.tmuxSession}:${window}`;

/** A stable, target-safe window name for one conversation. A hash keeps two
 *  ids that share a prefix apart, and no `:`/`.` can split the tmux target. */
export function sessionWindowName(tool: HistoryTool, id: string): string {
  return `agent-${tool}-${createHash("sha256").update(id).digest("hex").slice(0, 10)}`;
}

/** The command typed into the pane. Fixed flags; the id is validated and
 *  single-quoted, so nothing from a transcript can become a shell word. */
export function resumeCommand(tool: HistoryTool, id: string): string {
  return `${tool} ${RESUME_FLAG[tool]} ${shq(id)}`;
}

async function execOk(ref: string, script: string): Promise<void> {
  const r = await getDriver().exec(ref, ["sh", "-c", script]);
  if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `command failed (${r.exitCode})`);
}

/** Open a conversation in the project's VM: start it if it is stopped, make
 *  sure the tmux session exists, focus the conversation's window (or create it
 *  and type the resume command), and make it the active window. Returns the
 *  tmux window name. Throws when the id is not in this project's index. */
export async function openAgentSession(projectId: string, tool: unknown, sessionId: unknown): Promise<{ ok: true; window: string }> {
  if (!isTool(tool)) throw new Error("not an agent tool");
  if (typeof sessionId !== "string" || !SAFE_ID.test(sessionId)) throw new Error("not a session id");
  const p = getProject(projectId);
  if (!p) throw new Error("project not found");
  if (p.state === "destroyed") throw new Error("project has been destroyed");

  // Never trust the caller's id alone: it has to be a conversation this
  // project's own store knows, and its cwd comes from that store.
  const found = listAgentSessions(p).sessions.find((s) => s.tool === tool && s.id === sessionId);
  if (!found) throw new Error("session not found in this project's history");

  if (p.state !== "running") await startProject(projectId);
  const ref = refFor(p.name);
  const session = config.tmuxSession;
  await execOk(ref, `tmux has-session -t ${shq(session)} 2>/dev/null || ` +
    `tmux new-session -d -s ${shq(session)} -c ${shq(config.guestWorkdir)}`);

  const window = sessionWindowName(tool, sessionId);
  const target = tmuxTarget(window);
  const list = await getDriver().exec(ref, ["tmux", "list-windows", "-t", session, "-F", "#{window_name}"]);
  if (list.exitCode === 0 && list.stdout.split("\n").map((s) => s.trim()).includes(window)) {
    await execOk(ref, `tmux select-window -t ${shq(target)}`);
    return { ok: true, window };
  }

  await execOk(ref, `tmux new-window -t ${shq(session)} -n ${shq(window)} -c ${shq(found.cwd)}`);
  // the shell is spawned by tmux's server; one short beat, then type the
  // command so the pane keeps a shell after the agent exits
  await execOk(ref, `sleep 0.3; tmux send-keys -t ${shq(target)} -l -- ${shq(resumeCommand(tool, sessionId))}; ` +
    `tmux send-keys -t ${shq(target)} Enter`);
  return { ok: true, window };
}
