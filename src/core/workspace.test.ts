// The workspace snapshot: what the terminal looked like, and putting it back.
// The guest script is faked; the parsing, session matching and restore script
// are real.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { config } from "../config";
import { db } from "../db";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { historyRoot, prepareHistory } from "./history";
import { getProject } from "./projects";
import { updateSettings } from "./settings";
import { captureScript, captureWorkspace, findSessionPane, forgetWorkspace, readWorkspace, restoreWorkspace, type WorkspaceState } from "./workspace";

const ID = "44444444-4444-4444-8444-444444444444";
const driver = getDriver();
const project = (id: string) => {
  makeProject(id);
  const p = getProject(id)!;
  prepareHistory(p);
  mkdirSync(join(historyRoot(), id, "claude/projects/-home-agent-workdir"), { recursive: true });
  writeFileSync(join(historyRoot(), id, "claude/projects/-home-agent-workdir", `${ID}.jsonl`), [
    JSON.stringify({ type: "user", message: { role: "user", content: "keep me" }, cwd: config.guestWorkdir, sessionId: ID }),
  ].join("\n") + "\n");
  return { id: p.id, name: p.name, history_key: null, ref: `sadbox-${p.name}` };
};
const snapshotFile = (id: string) => join(config.dataDir, "agents", "sessions", id, "workspace.json");

beforeEach(() => { rmSync(historyRoot(), { recursive: true, force: true }); });
afterAll(() => { rmSync(historyRoot(), { recursive: true, force: true }); });

const captureOutput = [
  "W\t@1\t0\tclaude\tbb62,80x24,0,0,0\t1",
  "P\t@1\t%1\t0\t/home/agent/workdir\tclaude\t100\t1",
  "P\t@1\t%2\t1\t/home/agent/workdir\tbash\t101\t0",
  "R\t  100     1 claude   /home/agent/.local/bin/claude",
  "R\t  101   100 bash     -bash",
  "A\t100\t120",
  "A\t101\t60",
].join("\n");

describe("capturing", () => {
  test("the guest script is valid POSIX shell", () => {
    const r = Bun.spawnSync(["sh", "-n", "-c", captureScript()]);
    expect(r.exitCode).toBe(0);
  });

  test("records panes, cwd, layout and the one agent's live session", async () => {
    const p = project("ws-cap");
    const exec = spyOn(driver, "exec").mockImplementation(async () => ({ exitCode: 0, stdout: captureOutput, stderr: "" }));
    try {
      const snap = await captureWorkspace(p);
      expect(snap).toMatchObject({ version: 1, projectId: p.id });
      expect(snap!.windows).toEqual([{
        name: "claude", layout: "bb62,80x24,0,0,0", active: true,
        panes: [
          { cwd: config.guestWorkdir, agent: "claude", sessionId: ID, active: true },
          { cwd: config.guestWorkdir, agent: null, sessionId: null, active: false },
        ],
      }]);
      expect(readWorkspace(p.id)).toEqual(snap);
      expect(findSessionPane(p.id, "claude", ID)).toMatchObject({ window: 0, pane: 0, cwd: config.guestWorkdir });
      expect(JSON.parse(readFileSync(snapshotFile(p.id), "utf8")).windows).toHaveLength(1);
    } finally { exec.mockRestore(); }
  });

  test("two panes of the same tool and cwd get no session id rather than the wrong one", async () => {
    const p = project("ws-two");
    const out = [
      "W\t@1\t0\twork\tbb62,80x24,0,0,0\t1",
      "P\t@1\t%1\t0\t/home/agent/workdir\tclaude\t100\t1",
      "P\t@1\t%2\t1\t/home/agent/workdir\tclaude\t102\t0",
      "R\t100 1 claude /home/agent/.local/bin/claude",
      "R\t102 101 claude /home/agent/.local/bin/claude",
      "A\t100 120", "A\t102 60",
    ].join("\n");
    const exec = spyOn(driver, "exec").mockImplementation(async () => ({ exitCode: 0, stdout: out, stderr: "" }));
    try {
      const snap = await captureWorkspace(p);
      expect(snap!.windows[0].panes.map((x) => x.sessionId)).toEqual([null, null]);
      expect(snap!.windows[0].panes.map((x) => x.agent)).toEqual(["claude", "claude"]);
    } finally { exec.mockRestore(); }
  });

  test("a stopped VM (no tmux session) captures nothing and leaves the last snapshot", async () => {
    const p = project("ws-stopped");
    const snap: WorkspaceState = {
      version: 1, projectId: p.id, capturedAt: new Date(0).toISOString(),
      windows: [{ name: "kept", layout: "", active: true, panes: [{ cwd: config.guestWorkdir, agent: null, sessionId: null, active: true }] }],
    };
    mkdirSync(dirname(snapshotFile(p.id)), { recursive: true });
    writeFileSync(snapshotFile(p.id), JSON.stringify(snap));
    const exec = spyOn(driver, "exec").mockImplementation(async () => ({ exitCode: 3, stdout: "", stderr: "" }));
    try {
      expect(await captureWorkspace(p)).toBeNull();
      expect(readWorkspace(p.id)).toEqual(snap);
    } finally { exec.mockRestore(); }
  });
});

describe("restoring", () => {
  const snap = (id: string): WorkspaceState => ({
    version: 1, projectId: id, capturedAt: new Date().toISOString(),
    windows: [{
      name: "claude", layout: "bb62,80x24,0,0,0", active: true,
      panes: [
        { cwd: config.guestWorkdir, agent: "claude", sessionId: ID, active: true },
        { cwd: `${config.guestWorkdir}/app`, agent: null, sessionId: null, active: false },
      ],
    }],
  });

  test("recreates the windows/panes/layout (agent resume is Phase 3)", async () => {
    const p = project("ws-res");
    mkdirSync(dirname(snapshotFile(p.id)), { recursive: true });
    writeFileSync(snapshotFile(p.id), JSON.stringify(snap(p.id)));
    updateSettings({ restoreWorkspace: true, resumeAgents: true });
    const scripts: string[] = [];
    const exec = spyOn(driver, "exec").mockImplementation(async (_ref, cmd) => {
      if (cmd[0] === "sh") scripts.push(cmd[2]);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    try {
      expect(await restoreWorkspace(p)).toEqual({ restored: true, windows: 1, panes: 2 });
      const script = scripts.join("\n");
      expect(script).toContain("tmux kill-session");
      expect(script).toContain("tmux new-session");
      expect(script).toContain("tmux split-window");
      expect(script).toContain("tmux select-layout");
      expect(script).toContain("tmux select-window");
      expect(script).toContain("tmux send-keys");
      expect(script).toContain("claude -r");
      expect(script).toContain("tmux send-keys -t 'main:0.0' Enter");
    } finally { exec.mockRestore(); }
  });

  test("the setting turns restore off; forgetting removes the snapshot", async () => {
    const p = project("ws-off");
    mkdirSync(dirname(snapshotFile(p.id)), { recursive: true });
    writeFileSync(snapshotFile(p.id), JSON.stringify(snap(p.id)));
    updateSettings({ restoreWorkspace: false, resumeAgents: true });
    const exec = spyOn(driver, "exec").mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    try {
      expect(await restoreWorkspace(p)).toEqual({ restored: false });
      expect(exec).not.toHaveBeenCalled();
      expect(readWorkspace(p.id)).not.toBeNull();
      forgetWorkspace(p.id);
      expect(readWorkspace(p.id)).toBeNull();
      expect(existsSync(snapshotFile(p.id))).toBe(false);
    } finally { exec.mockRestore(); updateSettings({ restoreWorkspace: true, resumeAgents: true }); }
  });

  test("layout can come back while agents stay shells", async () => {
    const p = project("ws-noresume");
    mkdirSync(dirname(snapshotFile(p.id)), { recursive: true });
    writeFileSync(snapshotFile(p.id), JSON.stringify(snap(p.id)));
    updateSettings({ restoreWorkspace: true, resumeAgents: false });
    const scripts: string[] = [];
    const exec = spyOn(driver, "exec").mockImplementation(async (_ref, cmd) => {
      if (cmd[0] === "sh") scripts.push(cmd[2]);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    try {
      expect((await restoreWorkspace(p)).restored).toBe(true);
      const script = scripts.join("\n");
      expect(script).toContain("tmux new-session");
      expect(script).not.toContain("tmux send-keys");
    } finally { exec.mockRestore(); updateSettings({ restoreWorkspace: true, resumeAgents: true }); }
  });

  test("a snapshot from another project is never used", () => {
    const p = project("ws-other");
    mkdirSync(dirname(snapshotFile(p.id)), { recursive: true });
    writeFileSync(snapshotFile(p.id), JSON.stringify({ ...snap(p.id), projectId: "someone-else" }));
    expect(readWorkspace(p.id)).toBeNull();
  });
});
