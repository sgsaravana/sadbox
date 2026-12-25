// The session index reads Claude/omp/opencode stores without writing them, and
// opening a conversation only ever resumes an id that store knows.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { config } from "../config";
import { db } from "../db";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { historyRoot, prepareHistory } from "./history";
import { getProject } from "./projects";
import { deleteAgentSession, listAgentSessions, resumeCommand, sessionWindowName } from "./sessions";
import { openAgentSession } from "./sessionopen";
import { updateSettings } from "./settings";

const CLAUDE_ID = "11111111-1111-4111-8111-111111111111";
const OMP_ID = "019c625b-b900-7000-8000-000000000001";
const OC_ID = "ses_3b83289c3ffefl99iXXlgfRxtp";

const project = (id: string) => {
  makeProject(id);
  const p = getProject(id)!;
  prepareHistory(p);
  return p;
};
const rootOf = (id: string) => join(historyRoot(), id);
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";

beforeEach(() => { rmSync(historyRoot(), { recursive: true, force: true }); });
const driver = getDriver();
afterAll(() => { rmSync(historyRoot(), { recursive: true, force: true }); });

describe("the session index", () => {
  test("reads Claude transcripts, with the summary as the title", () => {
    const p = project("sess-claude");
    put(join(rootOf(p.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`), jsonl([
      { type: "mode", mode: "normal", sessionId: CLAUDE_ID },
      { type: "summary", summary: "Fix the login flow", leafUuid: "x" },
      { type: "user", message: { role: "user", content: "please fix it" }, cwd: config.guestWorkdir, sessionId: CLAUDE_ID },
    ]));
    const index = listAgentSessions(p);
    expect(index).toMatchObject({ projectName: p.name, storeKey: p.id, legacy: false });
    expect(index.sessions).toEqual([{
      tool: "claude", id: CLAUDE_ID, title: "Fix the login flow",
      cwd: config.guestWorkdir, updatedAt: expect.any(String),
    }]);
  });

  test("reads omp's title slot and header", () => {
    const p = project("sess-omp");
    put(join(rootOf(p.id), "omp/sessions/-workdir", `20261206T100000_${OMP_ID}.jsonl`), jsonl([
      { type: "title", v: 1, title: "Plan the release", updatedAt: "2026-12-06T10:00:00.000Z", pad: "" },
      { type: "session", version: 3, id: OMP_ID, cwd: `${config.guestWorkdir}/app`, title: "Plan the release" },
      { type: "message", message: { role: "user", content: "lets plan" } },
    ]));
    expect(listAgentSessions(p).sessions[0]).toMatchObject({
      tool: "omp", id: OMP_ID, title: "Plan the release", cwd: `${config.guestWorkdir}/app`,
    });
  });

  test("reads opencode's database, skipping archived and child sessions", () => {
    const p = project("sess-oc");
    const path = join(rootOf(p.id), "opencode/db/opencode.db");
    mkdirSync(dirname(path), { recursive: true });
    const oc = new Database(path);
    oc.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER)");
    oc.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, NULL)", [OC_ID, config.guestWorkdir, "Ship the picker", 1_770_000_000_000]);
    oc.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)", ["ses_archived", config.guestWorkdir, "Old one", 1_700_000_000_000, 1]);
    oc.run("INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL)", ["ses_child", OC_ID, config.guestWorkdir, "Child", 1_770_000_000_001]);
    oc.close();
    expect(listAgentSessions(p).sessions).toEqual([{
      tool: "opencode", id: OC_ID, title: "Ship the picker",
      cwd: config.guestWorkdir, updatedAt: new Date(1_770_000_000_000).toISOString(),
    }]);
  });

  test("reads a WAL-mode opencode database through a safe copy", () => {
    const p = project("sess-oc-wal");
    const path = join(rootOf(p.id), "opencode/db/opencode.db");
    mkdirSync(dirname(path), { recursive: true });
    const oc = new Database(path);
    oc.run("PRAGMA journal_mode=WAL");
    oc.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER)");
    oc.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, NULL)", [OC_ID, config.guestWorkdir, "WAL session", 1_770_000_000_000]);
    try {
      expect(listAgentSessions(p).sessions).toEqual([{
        tool: "opencode", id: OC_ID, title: "WAL session",
        cwd: config.guestWorkdir, updatedAt: new Date(1_770_000_000_000).toISOString(),
      }]);
    } finally {
      oc.close();
    }
  });

  test("never follows symlinks in a VM-written store", () => {
    const p = project("sess-symlink");
    const outside = mkdtempSync(join(tmpdir(), "sadbox-sess-outside-"));
    try {
      const transcript = join(outside, "transcript.jsonl");
      writeFileSync(transcript, jsonl([
        { type: "user", message: { role: "user", content: "outside" }, cwd: config.guestWorkdir, sessionId: CLAUDE_ID },
      ]));
      const bucket = join(rootOf(p.id), "claude/projects/-home-agent-workdir");
      mkdirSync(bucket, { recursive: true });
      symlinkSync(transcript, join(bucket, `${CLAUDE_ID}.jsonl`));

      const ocOutside = join(outside, "opencode.db");
      const dbOut = new Database(ocOutside);
      dbOut.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER)");
      dbOut.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, NULL)", [OC_ID, config.guestWorkdir, "Outside", 1_770_000_000_000]);
      dbOut.close();
      const ocPath = join(rootOf(p.id), "opencode/db/opencode.db");
      mkdirSync(dirname(ocPath), { recursive: true });
      symlinkSync(ocOutside, ocPath);

      symlinkSync(outside, join(rootOf(p.id), "omp/sessions/-outside"));
      expect(listAgentSessions(p).sessions).toEqual([]);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  test("never reads another project's store", () => {
    const a = project("sess-a");
    const b = project("sess-b");
    put(join(rootOf(a.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`), jsonl([
      { type: "user", message: { role: "user", content: "only mine" }, cwd: config.guestWorkdir, sessionId: CLAUDE_ID },
    ]));
    expect(listAgentSessions(a).sessions.map((s) => s.id)).toEqual([CLAUDE_ID]);
    expect(listAgentSessions(b).sessions).toEqual([]);
  });

  test("reads a pre-v0.9 name-keyed store, marked legacy", () => {
    const p = project("sess-legacy");
    db.query("UPDATE projects SET history_key = 'old-name' WHERE id = ?").run(p.id);
    const old = getProject(p.id)!;
    prepareHistory(old);
    put(join(historyRoot(), "old-name", "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`), jsonl([
      { type: "user", message: { role: "user", content: "kept" }, cwd: config.guestWorkdir, sessionId: CLAUDE_ID },
    ]));
    expect(listAgentSessions(old)).toMatchObject({ storeKey: "old-name", legacy: true });
    expect(listAgentSessions(old).sessions[0].title).toBe("kept");
  });

  test("a bad cwd falls back to the workdir; a bad id is not listed", () => {
    const p = project("sess-bad");
    const dir = join(rootOf(p.id), "claude/projects/-etc");
    put(join(dir, `${CLAUDE_ID}.jsonl`), jsonl([
      { type: "user", message: { role: "user", content: "outside" }, cwd: "/etc", sessionId: CLAUDE_ID },
    ]));
    put(join(dir, "--danger.jsonl"), jsonl([{ type: "user", message: { role: "user", content: "no" }, cwd: "/etc" }]));
    const index = listAgentSessions(p);
    expect(index.sessions).toHaveLength(1);
    expect(index.sessions[0].cwd).toBe(config.guestWorkdir);
  });
});

describe("deleting a conversation", () => {
  test("removes a Claude transcript and its rewind history", () => {
    const p = project("sess-del-claude");
    const file = join(rootOf(p.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`);
    put(file, jsonl([{ type: "user", message: { role: "user", content: "delete me" }, cwd: config.guestWorkdir, sessionId: CLAUDE_ID }]));
    const history = join(rootOf(p.id), "claude/file-history", CLAUDE_ID);
    mkdirSync(history, { recursive: true });
    writeFileSync(join(history, "a@v1"), "old\n");
    const artifacts = join(rootOf(p.id), "claude/projects/-home-agent-workdir", CLAUDE_ID, "tool-results");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "r1"), "result\n");
    expect(deleteAgentSession(p, "claude", CLAUDE_ID)).toEqual({ ok: true });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(history)).toBe(false);
    expect(existsSync(artifacts)).toBe(false);
    expect(listAgentSessions(p).sessions).toEqual([]);
  });

  test("removes an omp session file by its id suffix", () => {
    const p = project("sess-del-omp");
    const dir = join(rootOf(p.id), "omp/sessions/-workdir");
    const file = join(dir, `20261206T100000_${OMP_ID}.jsonl`);
    put(file, jsonl([{ type: "session", version: 3, id: OMP_ID, cwd: config.guestWorkdir }]));
    const artifacts = join(dir, `20261206T100000_${OMP_ID}`);
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "spill"), "artifact\n");
    deleteAgentSession(p, "omp", OMP_ID);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(artifacts)).toBe(false);
  });

  test("removes an opencode session and its messages with SQLite cascades", () => {
    const p = project("sess-del-oc");
    const path = join(rootOf(p.id), "opencode/db/opencode.db");
    mkdirSync(dirname(path), { recursive: true });
    const oc = new Database(path);
    oc.run("PRAGMA foreign_keys = ON");
    oc.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER)");
    oc.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id) ON DELETE CASCADE)");
    oc.run("CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT REFERENCES message(id) ON DELETE CASCADE)");
    oc.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, NULL)", [OC_ID, config.guestWorkdir, "Delete me", 1_770_000_000_000]);
    oc.run("INSERT INTO message VALUES ('m1', ?)", [OC_ID]);
    oc.run("INSERT INTO part VALUES ('p1', 'm1')");
    oc.close();
    deleteAgentSession(p, "opencode", OC_ID);
    const check = new Database(path, { readonly: true });
    expect(check.query<{ n: number }, []>("SELECT count(*) AS n FROM session").get()!.n).toBe(0);
    expect(check.query<{ n: number }, []>("SELECT count(*) AS n FROM message").get()!.n).toBe(0);
    expect(check.query<{ n: number }, []>("SELECT count(*) AS n FROM part").get()!.n).toBe(0);
    check.close();
  });

  test("never touches another project or an id it does not know", () => {
    const a = project("sess-del-a");
    const b = project("sess-del-b");
    const file = join(rootOf(a.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`);
    put(file, jsonl([{ type: "user", message: { role: "user", content: "mine" }, cwd: config.guestWorkdir, sessionId: CLAUDE_ID }]));
    expect(() => deleteAgentSession(b, "claude", CLAUDE_ID)).toThrow(/not found in this project/);
    expect(existsSync(file)).toBe(true);
    expect(() => deleteAgentSession(a, "nope", CLAUDE_ID)).toThrow(/not an agent tool/);
    expect(() => deleteAgentSession(a, "claude", "../etc/passwd")).toThrow(/not a session id/);
  });
});

describe("opening a conversation", () => {
  test("the resume command and window name are built from a validated id", () => {
    expect(resumeCommand("claude", CLAUDE_ID)).toBe(`claude -r '${CLAUDE_ID}'`);
    expect(resumeCommand("omp", OMP_ID)).toBe(`omp --resume '${OMP_ID}'`);
    expect(resumeCommand("opencode", OC_ID)).toBe(`opencode -s '${OC_ID}'`);
    expect(sessionWindowName("omp", OMP_ID)).toMatch(/^agent-omp-[0-9a-f]{10}$/);
    expect(sessionWindowName("omp", OMP_ID)).toBe(sessionWindowName("omp", OMP_ID));
  });

  test("starts the agent in a new tmux window in the session's cwd", async () => {
    const p = project("sess-open");
    const id = CLAUDE_ID;
    put(join(rootOf(p.id), "claude/projects/-home-agent-workdir", `${id}.jsonl`), jsonl([
      { type: "user", message: { role: "user", content: "resume me" }, cwd: config.guestWorkdir, sessionId: id },
    ]));
    const calls: string[][] = [];
    const exec = spyOn(driver, "exec").mockImplementation(async (_ref, cmd) => {
      calls.push(cmd);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    try {
      const out = await openAgentSession(p.id, "claude", id);
      expect(out).toEqual({ ok: true, window: sessionWindowName("claude", id) });
      const scripts = calls.filter((c) => c[0] === "sh").map((c) => c[2]);
      expect(scripts.some((s) => s.includes("tmux new-window") && s.includes(config.guestWorkdir))).toBe(true);
      expect(scripts.some((s) => s.includes("tmux send-keys") && s.includes("claude -r"))).toBe(true);
    } finally { exec.mockRestore(); }
  });

  test("selects the pane auto-resume already opened instead of starting a second one", async () => {
    const p = project("sess-reuse");
    put(join(rootOf(p.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`), jsonl([
      { type: "user", message: { role: "user", content: "already back" }, cwd: config.guestWorkdir, sessionId: CLAUDE_ID },
    ]));
    const snap = join(config.dataDir, "agents", "sessions", p.id, "workspace.json");
    mkdirSync(dirname(snap), { recursive: true });
    writeFileSync(snap, JSON.stringify({
      version: 1, projectId: p.id, capturedAt: new Date().toISOString(),
      windows: [{ name: "claude", layout: "", active: true, panes: [
        { cwd: config.guestWorkdir, agent: "claude", sessionId: CLAUDE_ID, active: true },
      ] }],
    }));
    updateSettings({ restoreWorkspace: true, resumeAgents: true });
    const calls: string[][] = [];
    const exec = spyOn(driver, "exec").mockImplementation(async (_ref, cmd) => {
      calls.push(cmd);
      if (cmd[0] === "tmux" && cmd[1] === "display-message") return { exitCode: 0, stdout: "claude\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    try {
      expect((await openAgentSession(p.id, "claude", CLAUDE_ID)).ok).toBe(true);
      expect(calls.some((c) => c[0] === "tmux" && c[1] === "new-window")).toBe(false);
      expect(calls.some((c) => c[0] === "sh" && c[2].includes("select-window"))).toBe(true);
    } finally { exec.mockRestore(); }
  });

  test("refuses an id this project's store does not know", async () => {
    const p = project("sess-unknown");
    const exec = spyOn(driver, "exec").mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    try {
      await expect(openAgentSession(p.id, "claude", CLAUDE_ID)).rejects.toThrow(/not found in this project/);
      expect(exec).not.toHaveBeenCalled();
    } finally { exec.mockRestore(); }
  });
});
