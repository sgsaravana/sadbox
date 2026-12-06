// The terminal workspace a project's VM had when it last stopped: its tmux
// windows, panes, working directories and the conversation each agent pane was
// in (docs/research/19, Phase 2). Captured from the guest — periodically and
// just before a stop — and recreated on start. A pane with a known conversation
// gets its resume command typed into it, but not executed: Phase 3 will send
// Enter behind a setting.
//
// The snapshot is host-side, keyed by project id:
//   ~/.sadbox/agents/sessions/<project-id>/workspace.json
// It holds only agent names, validated ids and guest cwds — never commands or
// output.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { config } from "../config";
import { getDriver } from "../driver";
import type { HistoryOwner, HistoryTool } from "./history";
import { guestCwd, listAgentSessions, resumeCommand } from "./sessions";
import { getSettings } from "./settings";

export interface PaneState {
  cwd: string;
  agent: HistoryTool | null;
  sessionId: string | null;
  active: boolean;
}
export interface WindowState {
  name: string;
  layout: string;
  active: boolean;
  panes: PaneState[];
}
export interface WorkspaceState {
  version: 1;
  projectId: string;
  capturedAt: string;
  windows: WindowState[];
}

/** What a capture/restore needs: the project row's history identity and the
 *  driver ref. Structural, so this module does not import core/projects.ts. */
export interface WorkspaceOwner extends HistoryOwner {
  ref: string;
}

const T = "\t";
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const SESSION = config.tmuxSession;
const MAX_WINDOWS = 20;
const MAX_PANES_PER_WINDOW = 12;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LAYOUT = /^[0-9a-fx,{}\[\]]+$/i;

function storeDir(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`not a project id: ${id}`);
  return join(config.dataDir, "agents", "sessions", id);
}
const snapshotPath = (id: string) => join(storeDir(id), "workspace.json");

/** Drop a project's snapshot: its VM is being rebuilt or destroyed, so the old
 *  workspace no longer exists. */
export function forgetWorkspace(id: string): void {
  try { rmSync(storeDir(id), { recursive: true, force: true }); } catch {}
}

export function readWorkspace(id: string): WorkspaceState | null {
  try {
    const raw = readFileSync(snapshotPath(id), "utf8");
    const s = JSON.parse(raw) as Partial<WorkspaceState>;
    if (s?.version !== 1 || s.projectId !== id || !Array.isArray(s.windows)) return null;
    if (!s.windows.every((w) => w && Array.isArray(w.panes) && w.panes.every((p) => p && typeof p === "object"))) return null;
    return s as WorkspaceState;
  } catch { return null; }
}

function writeWorkspace(s: WorkspaceState): void {
  const dir = storeDir(s.projectId);
  mkdirSync(dir, { recursive: true });
  const path = snapshotPath(s.projectId);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

// ---- capture -----------------------------------------------------------------

interface Proc { pid: number; ppid: number; comm: string; args: string }
interface CapturePane {
  winId: string; paneId: string; index: number; cwd: string; cmd: string; pid: number; active: boolean;
}
interface CaptureWindow { id: string; index: number; name: string; layout: string; active: boolean; panes: CapturePane[] }

export const captureScript = () => [
  `tmux has-session -t ${q(SESSION)} 2>/dev/null || exit 3`,
  `tmux list-windows -t ${q(SESSION)} -F 'W${T}#{window_id}${T}#{window_index}${T}#{window_name}${T}#{window_layout}${T}#{window_active}'`,
  `tmux list-panes -t ${q(SESSION)} -F 'P${T}#{window_id}${T}#{pane_id}${T}#{pane_index}${T}#{pane_current_path}${T}#{pane_current_command}${T}#{pane_pid}${T}#{pane_active}'`,
  `ps -eo pid=,ppid=,comm=,args= | sed 's/^/R${T}/'`,
  `ps -eo pid=,etimes= | sed 's/^/A${T}/'`,
].join("\n");

/** Which agent, if any, a process is. `comm` catches the native installs;
 *  Bun/Node entry points (omp, opencode) are identified by their arguments. */
function agentOf(p: Proc): HistoryTool | null {
  const c = p.comm.toLowerCase();
  if (c === "claude") return "claude";
  if (c === "omp" || c.includes("pi-coding-agen")) return "omp";
  if (c === "opencode") return "opencode";
  if (c === "bun" || c === "node") {
    const a = p.args;
    if (/oh-my-pi|pi-coding-agent/.test(a)) return "omp";
    if (/\bomp\b/.test(a)) return "omp";
    if (/\bopencode\b/.test(a)) return "opencode";
    if (/\bclaude\b/.test(a)) return "claude";
  }
  return null;
}

function parseCapture(out: string): { windows: CaptureWindow[]; procs: Map<number, Proc>; ages: Map<number, number> } {
  const windows = new Map<string, CaptureWindow>();
  const procs = new Map<number, Proc>();
  const ages = new Map<number, number>();
  for (const raw of out.split("\n")) {
    if (raw.startsWith(`W${T}`)) {
      const [id = "", index = "", name = "", layout = "", active = ""] = raw.slice(2).split(T);
      const n = Number(index);
      if (!id || !Number.isInteger(n)) continue;
      windows.set(id, { id, index: n, name: name.replace(/[\t\n]/g, " "), layout, active: active === "1", panes: [] });
    } else if (raw.startsWith(`P${T}`)) {
      const [winId = "", paneId = "", index = "", cwd = "", cmd = "", pid = "", active = ""] = raw.slice(2).split(T);
      const w = windows.get(winId), n = Number(index), p = Number(pid);
      if (!w || !paneId || !Number.isInteger(n) || !Number.isInteger(p)) continue;
      w.panes.push({ winId, paneId, index: n, cwd, cmd, pid: p, active: active === "1" });
    } else if (raw.startsWith(`R${T}`)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(raw.slice(2));
      if (!m) continue;
      procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), comm: m[3], args: m[4] ?? "" });
    } else if (raw.startsWith(`A${T}`)) {
      const m = /^\s*(\d+)\s+(\d+)/.exec(raw.slice(2));
      if (m) ages.set(Number(m[1]), Number(m[2]));
    }
  }
  return { windows: [...windows.values()].sort((a, b) => a.index - b.index), procs, ages };
}

interface AgentProc { tool: HistoryTool; pid: number }

function childrenOf(procs: Map<number, Proc>): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const p of procs.values()) {
    const list = out.get(p.ppid) ?? [];
    list.push(p.pid);
    out.set(p.ppid, list);
  }
  return out;
}

function descendants(pid: number, procs: Map<number, Proc>, children: Map<number, number[]>): Proc[] {
  const out: Proc[] = [];
  const seen = new Set<number>();
  const queue = [pid];
  while (queue.length) {
    const p = procs.get(queue.shift()!);
    if (!p || seen.has(p.pid)) continue;
    seen.add(p.pid);
    out.push(p);
    for (const c of children.get(p.pid) ?? []) queue.push(c);
  }
  return out;
}

/** Capture the running VM's workspace. Null when there is no tmux session (a
 *  stopped VM) or the guest does not answer; an old snapshot is left alone in
 *  that case, so a transient failure does not lose it. */
export async function captureWorkspace(o: WorkspaceOwner): Promise<WorkspaceState | null> {
  const r = await getDriver().exec(o.ref, ["sh", "-c", captureScript()], { timeoutMs: 5_000 });
  if (r.exitCode !== 0) return null;
  const { windows: capWindows, procs, ages } = parseCapture(r.stdout);
  if (!capWindows.length) return null;

  // Which live sessions belong to this project, for matching agent panes.
  const index = listAgentSessions(o).sessions;
  const now = Date.now();
  // without an elapsed time we cannot tell a fresh session from an old one,
  // so leave the pane's conversation unknown rather than guess
  const starts = (pid: number): number | null => {
    const age = ages.get(pid);
    return age == null ? null : now - age * 1000;
  };
  const children = childrenOf(procs);
  const paneAgents = new Map<CapturePane, AgentProc | null>();
  for (const w of capWindows) {
    for (const pane of w.panes) {
      const found = descendants(pane.pid, procs, children)
        .map((p) => ({ p, tool: agentOf(p) }))
        .find((x) => x.tool);
      paneAgents.set(pane, found ? { tool: found.tool!, pid: found.p.pid } : null);
    }
  }
  // A tool+cwd with more than one pane cannot be told apart reliably without a
  // process-level hook; leave those panes as shells rather than resume the
  // wrong conversation.
  const counts = new Map<string, number>();
  for (const [pane, agent] of paneAgents) {
    if (!agent) continue;
    const k = `${agent.tool}\0${guestCwd(pane.cwd)}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }

  const windows: WindowState[] = capWindows.slice(0, MAX_WINDOWS).map((w) => {
    const panes = w.panes.slice(0, MAX_PANES_PER_WINDOW).sort((a, b) => a.index - b.index).map((pane) => {
      const agent = paneAgents.get(pane) ?? null;
      const cwd = guestCwd(pane.cwd);
      let sessionId: string | null = null;
      if (agent && counts.get(`${agent.tool}\0${cwd}`) === 1) {
        const start = starts(agent.pid);
        const candidates = start == null ? [] : index
          .filter((s) => s.tool === agent.tool && s.cwd === cwd && Date.parse(s.updatedAt) >= start - 30_000)
          .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        if (candidates[0] && SAFE_ID.test(candidates[0].id)) sessionId = candidates[0].id;
      }
      return { cwd, agent: agent?.tool ?? null, sessionId, active: pane.active };
    });
    return { name: w.name, layout: LAYOUT.test(w.layout) ? w.layout : "", active: w.active, panes };
  }).filter((w) => w.panes.length);

  if (!windows.length) return null;
  const snapshot: WorkspaceState = {
    version: 1, projectId: o.id, capturedAt: new Date(now).toISOString(), windows,
  };
  writeWorkspace(snapshot);
  return snapshot;
}

// ---- restore -----------------------------------------------------------------

function cleanName(v: unknown, i: number): string {
  const s = typeof v === "string"
    ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/[.:]/g, "-").trim().slice(0, 40)
    : "";
  return s || `window-${i}`;
}

export interface SessionPane { window: number; pane: number; name: string; cwd: string }

/** Where a restored conversation should be, if the snapshot has it. The
 *  picker uses this to select the pane auto-resume already started instead of
 *  opening a second live instance of the same conversation. */
export function findSessionPane(id: string, tool: HistoryTool, sessionId: string): SessionPane | null {
  const snap = readWorkspace(id);
  if (!snap) return null;
  const windows = snap.windows
    .slice(0, MAX_WINDOWS)
    .map((w) => ({ ...w, panes: w.panes.slice(0, MAX_PANES_PER_WINDOW) }))
    .filter((w) => w.panes.length);
  for (const [wi, w] of windows.entries()) {
    for (const [pi, p] of w.panes.entries()) {
      if (p.agent === tool && p.sessionId === sessionId) {
        return { window: wi, pane: pi, name: cleanName(w.name, wi), cwd: guestCwd(p.cwd) };
      }
    }
  }
  return null;
}

/** Recreate the stored workspace in the VM's tmux session. The fresh session
 *  that startProject made is replaced. Returns whether anything was restored;
 *  a failure leaves a single shell session behind and is logged by the caller. */
export async function restoreWorkspace(o: WorkspaceOwner): Promise<{ restored: boolean; windows?: number; panes?: number }> {
  if (!getSettings().restoreWorkspace) return { restored: false };
  const snap = readWorkspace(o.id);
  if (!snap || !snap.windows.length) return { restored: false };

  const windows = snap.windows
    .slice(0, MAX_WINDOWS)
    .map((w) => ({ ...w, panes: w.panes.slice(0, MAX_PANES_PER_WINDOW) }))
    .filter((w) => w.panes.length);
  if (!windows.length) return { restored: false };

  const resume = getSettings().resumeAgents;
  const have = resume ? new Set(listAgentSessions(o).sessions.map((s) => `${s.tool}\0${s.id}`)) : null;
  // a cwd deleted inside the VM falls back to the workdir instead of failing
  const cdir = (c: string) => `"$(cdir ${q(guestCwd(c))})"`;
  const cmds = [
    "set -e",
    `cdir() { [ -d "$1" ] && printf '%s' "$1" || printf '%s' ${q(config.guestWorkdir)}; }`,
    `tmux kill-session -t ${q(SESSION)} 2>/dev/null || true`,
  ];
  let made = false, paneCount = 0;
  for (const [wi, w] of windows.entries()) {
    if (!made) {
      cmds.push(`tmux new-session -d -s ${q(SESSION)} -n ${q(cleanName(w.name, wi))} -c ${cdir(w.panes[0].cwd)}`);
      made = true;
    } else {
      cmds.push(`tmux new-window -t ${q(SESSION)} -n ${q(cleanName(w.name, wi))} -c ${cdir(w.panes[0].cwd)}`);
    }
    for (let pi = 1; pi < w.panes.length; pi++) {
      cmds.push(`tmux split-window -t ${q(`${SESSION}:${wi}`)} -c ${cdir(w.panes[pi].cwd)}`);
    }
    if (w.panes.length > 1 && LAYOUT.test(w.layout)) {
      cmds.push(`tmux select-layout -t ${q(`${SESSION}:${wi}`)} ${q(w.layout)} || true`);
    }
    if (have) {
      for (const [pi, pane] of w.panes.entries()) {
        if (pane.agent !== "claude" && pane.agent !== "omp" && pane.agent !== "opencode") continue;
        if (!pane.sessionId || !SAFE_ID.test(pane.sessionId)) continue;
        if (!have.has(`${pane.agent}\0${pane.sessionId}`)) continue;
        const target = q(`${SESSION}:${wi}.${pi}`);
        cmds.push(`tmux send-keys -t ${target} -l -- ${q(resumeCommand(pane.agent, pane.sessionId))} || true`);
        cmds.push(`tmux send-keys -t ${target} Enter || true`);
      }
    }
    paneCount += w.panes.length;
  }
  const activeWin = Math.max(0, windows.findIndex((w) => w.active));
  cmds.push(`tmux select-window -t ${q(`${SESSION}:${activeWin}`)} || true`);
  const activePane = Math.max(0, windows[activeWin].panes.findIndex((p) => p.active));
  cmds.push(`tmux select-pane -t ${q(`${SESSION}:${activeWin}.${activePane}`)} || true`);

  const r = await getDriver().exec(o.ref, ["sh", "-c", cmds.join("\n")], { timeoutMs: 20_000 });
  if (r.exitCode !== 0) {
    // leave a usable shell rather than no session at all
    await getDriver().exec(o.ref, ["sh", "-c",
      `tmux has-session -t ${q(SESSION)} 2>/dev/null || tmux new-session -d -s ${q(SESSION)} -c ${q(config.guestWorkdir)}`])
      .catch(() => {});
    throw new Error(r.stderr.trim() || `workspace restore failed (${r.exitCode})`);
  }
  return { restored: true, windows: windows.length, panes: paneCount };
}

/** Capture every running project (the periodic safety net, and the loop the
 *  supervisor starts). A stopped or unresponsive VM is skipped. */
let ticking = false;
export async function captureAllWorkspaces(projects: () => WorkspaceOwner[]): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const all = projects();
    let next = 0;
    const worker = async () => {
      for (;;) {
        const p = all[next++];
        if (!p) return;
        await captureWorkspace(p).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, all.length) }, worker));
  } finally { ticking = false; }
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** Every 30 s while the supervisor runs. The stop path captures once more just
 *  before shutdown, so a host that stops cleanly loses at most the last few
 *  seconds of layout. */
export function startWorkspaceLoop(projects: () => WorkspaceOwner[]): void {
  if (timer) return;
  const tick = () => {
    captureAllWorkspaces(projects).catch(() => {}).finally(() => { timer = setTimeout(tick, 30_000); });
  };
  timer = setTimeout(tick, 30_000);
}
