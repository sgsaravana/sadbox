// Opening one conversation in a project's VM. Kept apart from sessions.ts so
// the read-only index (used by the workspace snapshot too) does not import the
// VM lifecycle, which would make a cycle through core/projects.ts.
import { config } from "../config";
import { getDriver } from "../driver";
import { HISTORY_TOOLS, type HistoryTool } from "./history";
import { getProject, refFor, startProject } from "./projects";
import { listAgentSessions, resumeCommand, sessionWindowName } from "./sessions";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const isTool = (v: unknown): v is HistoryTool => typeof v === "string" && (HISTORY_TOOLS as readonly string[]).includes(v);
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const target = (window: string) => `${config.tmuxSession}:${window}`;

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
  const list = await getDriver().exec(ref, ["tmux", "list-windows", "-t", session, "-F", "#{window_name}"]);
  if (list.exitCode === 0 && list.stdout.split("\n").map((s) => s.trim()).includes(window)) {
    await execOk(ref, `tmux select-window -t ${shq(target(window))}`);
    return { ok: true, window };
  }

  await execOk(ref, `tmux new-window -t ${shq(session)} -n ${shq(window)} -c ${shq(found.cwd)}`);
  // the shell is spawned by tmux's server; one short beat, then type the
  // command so the pane keeps a shell after the agent exits
  await execOk(ref, `sleep 0.3; tmux send-keys -t ${shq(target(window))} -l -- ${shq(resumeCommand(tool, sessionId))}; ` +
    `tmux send-keys -t ${shq(target(window))} Enter`);
  return { ok: true, window };
}
