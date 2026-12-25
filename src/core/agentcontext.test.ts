// Context-window usage read from each agent's mounted history store, and the
// compact action that types the agent's own /compact into its tmux pane.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { config } from "../config";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { historyRoot, prepareHistory } from "./history";
import { getProject } from "./projects";
import { compactAgentContext, contextWindowFor, listAgentContext } from "./agentcontext";

const CLAUDE_ID = "11111111-1111-4111-8111-111111111111";
const OMP_ID = "019c625b-b900-7000-8000-0000000000aa";
const OC_ID = "ses_3b83289c3ffefl99iXXlgfRxtp";

const project = (id: string) => {
  makeProject(id);
  const p = getProject(id)!;
  prepareHistory(p);
  return p;
};
const storeOf = (id: string) => join(historyRoot(), id);
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
const recent = (path: string, when = Date.now()) => utimesSync(path, new Date(when), new Date(when));

beforeEach(() => { rmSync(historyRoot(), { recursive: true, force: true }); });
afterAll(() => { rmSync(historyRoot(), { recursive: true, force: true }); });

describe("contextWindowFor", () => {
  test("follows the larger windows of newer models and falls back to 200k", () => {
    expect(contextWindowFor("claude-opus-5-5")).toBe(1_000_000);
    expect(contextWindowFor("claude-sonnet-4-6")).toBe(1_000_000);
    expect(contextWindowFor("claude-sonnet-4-5-20250929")).toBe(200_000);
    expect(contextWindowFor("claude-opus-4-5", { betas: ["context-1m-2025-08-07"] })).toBe(1_000_000);
    expect(contextWindowFor("deepseek/deepseek-flash")).toBe(1_000_000);
    expect(contextWindowFor("deepseek/deepseek-v4-pro")).toBe(1_048_576);
    expect(contextWindowFor("some-local-model")).toBe(200_000);
  });
});

describe("reading agent context usage", () => {
  test("Claude usage: sums cached/input/output tokens, resets at a compact boundary", () => {
    const p = project("ctx-claude");
    const file = join(storeOf(p.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`);
    put(file, jsonl([
      { type: "summary", summary: "Fix the login flow" },
      { type: "user", message: { role: "user", content: "fix it" }, cwd: config.guestWorkdir },
      {
        type: "assistant",
        message: {
          role: "assistant", model: "claude-sonnet-4-5",
          usage: { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 150_000, output_tokens: 50 },
        },
      },
      { type: "system", subtype: "compact_boundary", content: "Conversation compacted" },
      { type: "assistant", message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: 20 } } },
    ]));
    const now = Date.now();
    recent(file, now);
    const [ctx] = listAgentContext(p, now);
    expect(ctx).toMatchObject({
      tool: "claude", id: CLAUDE_ID, title: "Fix the login flow", model: "claude-sonnet-4-5",
      tokens: 120, contextWindow: 200_000, active: true,
    });
    expect(ctx.percent).toBeCloseTo(0.06, 5);

    // a transcript untouched for hours is not a live conversation
    const old = now - 3 * 60 * 60_000;
    utimesSync(file, new Date(old), new Date(old));
    expect(listAgentContext(p, now)[0].active).toBe(false);
  });

  test("omp usage comes from the latest assistant totalTokens", () => {
    const p = project("ctx-omp");
    const file = join(storeOf(p.id), "omp/sessions/-workdir", `20261206T100000_${OMP_ID}.jsonl`);
    put(file, jsonl([
      { type: "title", v: 1, title: "Plan the release" },
      { type: "session", version: 3, id: OMP_ID, cwd: config.guestWorkdir },
      { type: "model_change", model: "deepseek/deepseek-flash" },
      { type: "message", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 749_850, cacheWrite: 0, totalTokens: 750_000 } } },
    ]));
    const now = Date.now();
    recent(file, now);
    const [ctx] = listAgentContext(p, now);
    expect(ctx).toMatchObject({ tool: "omp", id: OMP_ID, title: "Plan the release", tokens: 750_000, contextWindow: 1_000_000 });
    expect(ctx.percent).toBeCloseTo(75, 5);
  });

  test("opencode usage comes from the newest assistant message in its database", () => {
    const p = project("ctx-oc");
    const path = join(storeOf(p.id), "opencode/db/opencode.db");
    mkdirSync(dirname(path), { recursive: true });
    const now = Date.now();
    const oc = new Database(path);
    oc.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER, model TEXT)");
    oc.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)");
    oc.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, NULL, ?)", [OC_ID, config.guestWorkdir, "Ship the picker", now, "claude-opus-5-5"]);
    oc.run("INSERT INTO message VALUES (?, ?, ?, ?)", ["m1", OC_ID, now - 1000, JSON.stringify({ role: "user", content: "hi" })]);
    oc.run("INSERT INTO message VALUES (?, ?, ?, ?)", ["m2", OC_ID, now, JSON.stringify({
      role: "assistant", modelID: "claude-opus-5-5",
      tokens: { input: 1_000, output: 500, reasoning: 500, cache: { read: 718_000, write: 0 } },
    })]);
    oc.close();
    const [ctx] = listAgentContext(p, now);
    expect(ctx).toMatchObject({
      tool: "opencode", id: OC_ID, title: "Ship the picker", model: "claude-opus-5-5",
      tokens: 720_000, contextWindow: 1_000_000,
    });
    expect(ctx.percent).toBeCloseTo(72, 5);
  });

  test("reads a WAL-mode opencode database through a safe copy", () => {
    const p = project("ctx-oc-wal");
    const path = join(storeOf(p.id), "opencode/db/opencode.db");
    mkdirSync(dirname(path), { recursive: true });
    const oc = new Database(path);
    oc.run("PRAGMA journal_mode=WAL");
    oc.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER, model TEXT)");
    oc.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, NULL, ?)", [OC_ID, config.guestWorkdir, "WAL context", Date.now(), "claude-opus-5-5"]);
    try {
      expect(listAgentContext(p)[0]).toMatchObject({
        tool: "opencode", id: OC_ID, title: "WAL context", model: "claude-opus-5-5",
      });
    } finally {
      oc.close();
    }
  });

  test("symlinked files, directories and opencode databases are ignored", () => {
    const a = project("ctx-link-a");
    const b = project("ctx-link-b");
    const bClaude = join(storeOf(b.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`);
    put(bClaude, jsonl([{ type: "user", message: { role: "user", content: "not mine" } }]));
    const aClaude = join(storeOf(a.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`);
    mkdirSync(dirname(aClaude), { recursive: true });
    symlinkSync(bClaude, aClaude);

    const bOmp = join(storeOf(b.id), "omp/sessions/-workdir", `20261206T100000_${OMP_ID}.jsonl`);
    put(bOmp, jsonl([{ type: "title", title: "not mine" }]));
    const aOmpDir = join(storeOf(a.id), "omp/sessions");
    rmSync(aOmpDir, { recursive: true, force: true });
    mkdirSync(dirname(aOmpDir), { recursive: true });
    symlinkSync(dirname(bOmp), aOmpDir, "dir");

    const bDb = join(storeOf(b.id), "opencode/db/opencode.db");
    mkdirSync(dirname(bDb), { recursive: true });
    const oc = new Database(bDb);
    oc.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER, model TEXT)");
    oc.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, NULL, ?)", [OC_ID, config.guestWorkdir, "not mine", Date.now(), "claude-opus-5-5"]);
    oc.close();
    const aDb = join(storeOf(a.id), "opencode/db/opencode.db");
    mkdirSync(dirname(aDb), { recursive: true });
    symlinkSync(bDb, aDb);

    expect(listAgentContext(a)).toEqual([]);
  });

  test("only the project's own store is read", () => {
    const a = project("ctx-a");
    const b = project("ctx-b");
    const file = join(storeOf(a.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`);
    put(file, jsonl([
      { type: "user", message: { role: "user", content: "mine" }, cwd: config.guestWorkdir },
      { type: "assistant", message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 100_000 } } },
    ]));
    recent(file);
    expect(listAgentContext(a).map((c) => c.id)).toEqual([CLAUDE_ID]);
    expect(listAgentContext(b)).toEqual([]);
  });
});

describe("compacting a conversation", () => {
  const driver = getDriver();
  test("types /compact into the conversation's tmux pane", async () => {
    const p = project("ctx-compact");
    const file = join(storeOf(p.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`);
    put(file, jsonl([
      { type: "user", message: { role: "user", content: "work" }, cwd: config.guestWorkdir },
      { type: "assistant", message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 100_000 } } },
    ]));
    recent(file);
    const snap = join(config.dataDir, "agents", "sessions", p.id, "workspace.json");
    put(snap, JSON.stringify({
      version: 1, projectId: p.id, capturedAt: new Date().toISOString(),
      windows: [{
        name: "agent-claude-abc", layout: "", active: true,
        panes: [
          { cwd: config.guestWorkdir, agent: "claude", sessionId: CLAUDE_ID, active: true },
          { cwd: config.guestWorkdir, agent: null, sessionId: null, active: false },
        ],
      }],
    }));

    const calls: string[] = [];
    const exec = spyOn(driver, "exec").mockImplementation(async (_ref, argv) => {
      const script = String(argv[argv.length - 1] ?? "");
      calls.push(script);
      if (script.includes("tmux list-windows")) return { exitCode: 1, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    try {
      const r = await compactAgentContext(p.id, "claude", CLAUDE_ID);
      expect(r).toMatchObject({ ok: true, tool: "claude", sessionId: CLAUDE_ID, pane: 0 });
      const send = calls.find((c) => c.includes("send-keys"));
      expect(send).toBeTruthy();
      expect(send).toContain(`tmux send-keys -t '${config.tmuxSession}:0.0' -l -- '/compact'`);
      expect(send).toContain(`tmux send-keys -t '${config.tmuxSession}:0.0' Enter`);
    } finally {
      exec.mockRestore();
    }
  });

  test("refuses a session that is not open in a pane, and bad inputs", async () => {
    const p = project("ctx-nopane");
    const file = join(storeOf(p.id), "claude/projects/-home-agent-workdir", `${CLAUDE_ID}.jsonl`);
    put(file, jsonl([
      { type: "user", message: { role: "user", content: "work" }, cwd: config.guestWorkdir },
      { type: "assistant", message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 100_000 } } },
    ]));
    recent(file);
    const exec = spyOn(driver, "exec").mockImplementation(async () => ({ exitCode: 1, stdout: "", stderr: "" }));
    try {
      await expect(compactAgentContext(p.id, "nope", CLAUDE_ID)).rejects.toThrow(/not an agent tool/);
      await expect(compactAgentContext(p.id, "claude", "../bad")).rejects.toThrow(/not a session id/);
      await expect(compactAgentContext(p.id, "claude", CLAUDE_ID)).rejects.toThrow(/could not find this conversation's open terminal/);
    } finally {
      exec.mockRestore();
    }
  });
});
