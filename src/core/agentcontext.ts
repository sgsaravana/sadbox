// Agent context usage: how full each live conversation's context window is,
// read from the host-side history store the VM writes through its mount, and
// the one action the UI offers when it fills up — asking the agent to compact
// the conversation. Nothing here writes a transcript.
import { Database } from "bun:sqlite";
import { closeSync, openSync, readdirSync, readSync, statSync } from "fs";
import { basename, join } from "path";
import { config } from "../config";
import { getDriver } from "../driver";
import { HISTORY_TOOLS, historyKeyOf, historyRoot, type HistoryOwner, type HistoryTool } from "./history";
import { getProject, refFor } from "./projects";
import { captureWorkspace, findSessionPane } from "./workspace";

export interface AgentContext {
  tool: HistoryTool;
  id: string;
  title: string;
  model: string | null;
  tokens: number;
  contextWindow: number;
  percent: number;
  updatedAt: string;
  /** True when the transcript changed recently (the agent is working now). */
  active: boolean;
}

/** The prompt shows when context usage is above this share of the window. */
export const CONTEXT_ALERT_PERCENT = 70;
/** A conversation counts as live while its transcript changed this recently. */
const RECENT_MS = 30 * 60_000;
const TAIL_BYTES = 512 * 1024;
const HEAD_BYTES = 96 * 1024;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STORE_KEY = /^[a-z0-9][a-z0-9-]*$/;

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object";
const int = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const isTool = (v: unknown): v is HistoryTool => typeof v === "string" && (HISTORY_TOOLS as readonly string[]).includes(v);

/**
 * The context window a model's transcript is measured against. Transcripts
 * rarely carry it, so this follows the providers' published sizes (and omp's
 * bundled model catalog where it differs). Unknown models use 200k.
 */
export function contextWindowFor(model: string | null | undefined, opts: { betas?: string[] } = {}): number {
  const m = String(model || "").toLowerCase();
  if (opts.betas?.some((b) => /context-1m/i.test(b)) || /\[1m\]|\b1m\b/.test(m)) return 1_000_000;
  // Claude: 5-series and 4.6+ have a 1M window; earlier 4.x/3.x have 200k.
  if (/(?:^|\/)(?:anthropic\.)?claude-/.test(m) || /claude-(?:opus|sonnet|haiku)/.test(m)) {
    if (/(?:opus|sonnet|haiku)-(?:5(?:[.-]|$)|4-(?:[6-9]|[1-9]\d))/.test(m)) return 1_000_000;
    return 200_000;
  }
  if (/deepseek/.test(m)) {
    if (/deepseek-flash/.test(m)) return 1_000_000;
    if (/deepseek-v4|deepseek-v[5-9]/.test(m)) return 1_048_576;
    return 131_072;
  }
  if (/gemini/.test(m)) return 1_048_576;
  if (/minimax.*(?:m3|m4)|minimax-m(?:3|4)|minimax-m1/.test(m)) return 1_000_000;
  if (/minimax.*m2/.test(m)) return 204_800;
  if (/\bgpt-5/.test(m)) return 400_000;
  if (/\bgpt-4\.1/.test(m)) return 1_047_576;
  if (/\bgpt-4o|\bo[34]\b|\bo4-mini/.test(m)) return 200_000;
  if (/grok/.test(m)) return 256_000;
  if (/qwen|llama|mistral|codestral|glm/.test(m)) return 131_072;
  return 200_000;
}

function readSlice(path: string, maxBytes: number, fromEnd: boolean): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    const len = Math.min(size, maxBytes);
    const start = fromEnd ? size - len : 0;
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, start);
    return buf.subarray(0, n).toString("utf8");
  } catch { return ""; }
  finally { if (fd != null) try { closeSync(fd); } catch {} }
}
const readHead = (path: string) => readSlice(path, HEAD_BYTES, false);
const readTail = (path: string) => readSlice(path, TAIL_BYTES, true);

function jsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* a partial edge line, or a huge one */ }
  }
  return out;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => {
    if (typeof c === "string") return c;
    if (isObj(c) && typeof c.text === "string") return c.text;
    return "";
  }).join(" ");
}
function cleanTitle(v: unknown): string {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) : "";
}

/** Newest `.jsonl` under `dir` (up to a few levels of buckets). */
function newestJsonl(dir: string, depth = 3): { path: string; mtimeMs: number } | null {
  let best: { path: string; mtimeMs: number } | null = null;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0) {
        const found = newestJsonl(p, depth - 1);
        if (found && (!best || found.mtimeMs > best.mtimeMs)) best = found;
      }
    } else if (e.isFile() && e.name.endsWith(".jsonl")) {
      try {
        const mtimeMs = statSync(p).mtimeMs;
        if (!best || mtimeMs > best.mtimeMs) best = { path: p, mtimeMs };
      } catch {}
    }
  }
  return best;
}

function makeContext(
  tool: HistoryTool, id: string, title: string, model: string | null, tokens: number,
  updatedMs: number, now: number, betas?: string[],
): AgentContext | null {
  if (!SAFE_ID.test(id)) return null;
  const contextWindow = contextWindowFor(model, { betas });
  const percent = contextWindow > 0 ? (tokens / contextWindow) * 100 : 0;
  return {
    tool, id, title: title || `${tool} conversation`, model,
    tokens, contextWindow, percent,
    updatedAt: new Date(updatedMs).toISOString(),
    active: now - updatedMs <= RECENT_MS,
  };
}

function readClaude(root: string, now: number): AgentContext | null {
  const file = newestJsonl(join(root, "claude", "projects"));
  if (!file) return null;
  const id = basename(file.path, ".jsonl");
  if (!SAFE_ID.test(id)) return null;

  let title = "";
  for (const line of jsonLines(readHead(file.path))) {
    if (!isObj(line)) continue;
    if (!title && line.type === "summary" && typeof line.summary === "string") title = cleanTitle(line.summary);
    if (!title && line.type === "user" && !line.isMeta && isObj(line.message) && line.message.role === "user") {
      title = cleanTitle(textOf(line.message.content));
    }
  }

  // Walk the tail in order so a compact boundary resets the count, and the
  // last assistant usage/request tells us the model and tokens in use now.
  let tokens = 0;
  let model: string | null = null;
  let betas: string[] | undefined;
  for (const line of jsonLines(readTail(file.path))) {
    if (!isObj(line)) continue;
    if (line.type === "system" && line.subtype === "compact_boundary") { tokens = 0; continue; }
    if (line.type === "api-request" && isObj(line.params)) {
      if (typeof line.params.model === "string") model = line.params.model;
      if (Array.isArray(line.params.betas)) betas = line.params.betas.filter((b: unknown): b is string => typeof b === "string");
    }
    const msg = line.message;
    if (!isObj(msg) || !isObj(msg.usage)) continue;
    if (typeof msg.model === "string") model = msg.model;
    const u = msg.usage;
    const n =
      int(u.input_tokens) + int(u.cache_creation_input_tokens) + int(u.cache_read_input_tokens) + int(u.output_tokens);
    if (n > 0) tokens = n;
  }
  return makeContext("claude", id, title, model, tokens, file.mtimeMs, now, betas);
}

function readOmp(root: string, now: number): AgentContext | null {
  const file = newestJsonl(join(root, "omp", "sessions"));
  if (!file) return null;
  const base = basename(file.path, ".jsonl");
  let id = base.includes("_") ? base.slice(base.lastIndexOf("_") + 1) : base;
  let title = "";
  let model: string | null = null;
  for (const line of jsonLines(readHead(file.path))) {
    if (!isObj(line)) continue;
    if (!title && line.type === "title" && typeof line.title === "string") title = cleanTitle(line.title);
    if (line.type === "model_change" && typeof line.model === "string") model = line.model;
    if (line.type === "session") {
      if (typeof line.title === "string" && !title) title = cleanTitle(line.title);
      if (!SAFE_ID.test(id) && typeof line.id === "string") id = line.id;
    }
  }

  let tokens = 0;
  for (const line of jsonLines(readTail(file.path))) {
    if (!isObj(line)) continue;
    if (line.type === "model_change" && typeof line.model === "string") { model = line.model; continue; }
    const msg = line.message;
    if (!isObj(msg) || msg.role !== "assistant") continue;
    if (typeof msg.model === "string") model = msg.model;
    const usage = msg.usage;
    if (isObj(usage)) {
      const total = int(usage.totalTokens) || int(usage.input) + int(usage.output) + int(usage.cacheRead) + int(usage.cacheWrite);
      if (total > 0) tokens = total;
    } else if (isObj(msg.contextSnapshot)) {
      const snap = msg.contextSnapshot;
      const n = int(snap.promptTokens) + int(usage?.output);
      if (n > 0) tokens = n;
    }
  }
  return makeContext("omp", id, title, model, tokens, file.mtimeMs, now);
}

function readOpencode(root: string, now: number): AgentContext | null {
  const path = join(root, "opencode", "db", "opencode.db");
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 1000");
    const cols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(session)").all().map((c) => c.name));
    if (!cols.has("id")) return null;
    const where = [
      cols.has("parent_id") ? "parent_id IS NULL" : "",
      cols.has("time_archived") ? "time_archived IS NULL" : "",
    ].filter(Boolean).join(" AND ");
    const modelCol = cols.has("model") ? "model" : "NULL AS model";
    const dirCol = cols.has("directory") ? "directory" : "NULL AS directory";
    const row = db.query<{ id: string; title: string | null; directory: string | null; time_updated: number | null; model: string | null }, []>(
      `SELECT id, ${cols.has("title") ? "title" : "NULL AS title"}, ${dirCol},
              ${cols.has("time_updated") ? "time_updated" : "NULL AS time_updated"}, ${modelCol}
         FROM session ${where ? `WHERE ${where}` : ""}
        ORDER BY ${cols.has("time_updated") ? "time_updated" : "rowid"} DESC LIMIT 1`,
    ).get();
    if (!row || !SAFE_ID.test(row.id)) return null;
    const updatedMs = typeof row.time_updated === "number" && Number.isFinite(row.time_updated)
      ? row.time_updated : Date.now();

    let tokens = 0;
    let model = typeof row.model === "string" && row.model ? row.model : null;
    if (model?.startsWith("{")) {
      try {
        const m = JSON.parse(model);
        model = m.modelID || m.id || m.name || model;
      } catch {}
    }
    const msgCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(message)").all().map((c) => c.name));
    if (msgCols.has("data") && msgCols.has("session_id")) {
      const rows = db.query<{ data: string }, [string]>(
        `SELECT data FROM message WHERE session_id = ? ORDER BY ${msgCols.has("time_created") ? "time_created" : "rowid"} DESC LIMIT 100`,
      ).all(row.id);
      for (const r of rows) {
        let d: unknown;
        try { d = JSON.parse(r.data); } catch { continue; }
        if (!isObj(d)) continue;
        const info = isObj(d.info) ? d.info : d;
        const role = info.role ?? d.role;
        if (role !== "assistant") continue;
        const t = info.tokens ?? d.tokens;
        if (!isObj(t)) continue;
        const cache = isObj(t.cache) ? t.cache : {};
        const n = int(t.input) + int(t.output) + int(t.reasoning) + int(cache.read) + int(cache.write);
        if (n > 0) {
          tokens = n;
          if (typeof info.modelID === "string") model = info.modelID;
          else if (isObj(info.model) && typeof info.model.modelID === "string") model = info.model.modelID;
          break;
        }
      }
    }
    const title = cleanTitle(row.title ?? "");
    return makeContext("opencode", row.id, title, model, tokens, updatedMs, now);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

/** The latest conversation per agent tool in this project's history store,
 *  with its current context-window usage. Reads only that project's folder. */
export function listAgentContext(p: HistoryOwner, now = Date.now()): AgentContext[] {
  const key = historyKeyOf(p);
  if (!STORE_KEY.test(key)) return [];
  const root = join(historyRoot(), key);
  const out: AgentContext[] = [];
  for (const ctx of [readClaude(root, now), readOmp(root, now), readOpencode(root, now)]) {
    if (ctx) out.push(ctx);
  }
  return out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Ask the running agent in a VM to compact this conversation by typing its
 *  `/compact` command into the tmux pane that has it open. Only a session the
 *  project's own store indexes can be targeted, and the pane is resolved from
 *  a fresh workspace capture, never from caller-supplied window indices. */
export async function compactAgentContext(projectId: string, tool: unknown, sessionId: unknown): Promise<{
  ok: true; tool: HistoryTool; sessionId: string; window: string; pane: number;
}> {
  if (!isTool(tool)) throw new Error("not an agent tool");
  if (typeof sessionId !== "string" || !SAFE_ID.test(sessionId)) throw new Error("not a session id");
  const p = getProject(projectId);
  if (!p) throw new Error("project not found");
  if (p.state === "destroyed") throw new Error("project has been destroyed");
  if (p.state !== "running") throw new Error("the VM is not running");
  const known = listAgentContext(p).find((c) => c.tool === tool && c.id === sessionId);
  if (!known) throw new Error("session not found in this project's history");

  const ref = refFor(p.name);
  // Refresh the workspace snapshot while the VM is up, then locate the pane.
  await captureWorkspace({ id: p.id, name: p.name, history_key: p.history_key, ref }).catch(() => {});
  const pane = findSessionPane(p.id, tool, sessionId);
  if (!pane) throw new Error("could not find this conversation's open terminal in the VM — open it again first");

  const target = `${config.tmuxSession}:${pane.window}.${pane.pane}`;
  const command = `/compact`;
  const script = [
    `tmux has-session -t ${shq(config.tmuxSession)} 2>/dev/null || exit 3`,
    `tmux send-keys -t ${shq(target)} -l -- ${shq(command)} || exit 4`,
    `tmux send-keys -t ${shq(target)} Enter || exit 5`,
  ].join("\n");
  const r = await getDriver().exec(ref, ["sh", "-c", script], { timeoutMs: 10_000 });
  if (r.exitCode !== 0) {
    if (r.exitCode === 3) throw new Error("the VM's terminal session is not running");
    throw new Error(r.stderr.trim() || "could not reach the agent's terminal");
  }
  return { ok: true, tool, sessionId, window: pane.name, pane: pane.pane };
}
