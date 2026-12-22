// The context-usage route reports the live conversation's share of its window
// and the compact route validates the conversation against this project.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { config } from "../config";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { historyRoot, prepareHistory } from "../core/history";
import { getProject } from "../core/projects";
import { updateSettings } from "../core/settings";
import { startServer } from "./http";

const ID = "77777777-7777-4777-8777-777777777777";
const project = makeProject("ctxapi");
prepareHistory(getProject(project)!);
const file = join(historyRoot(), project, "claude/projects/-home-agent-workdir", `${ID}.jsonl`);
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, [
  { type: "sample", summary: "API context" },
  { type: "user", message: { role: "user", content: "API context" }, cwd: config.guestWorkdir, sessionId: ID },
  { type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 780_000 } } },
].map((l) => JSON.stringify(l)).join("\n") + "\n");

const driver = getDriver();
const exec = spyOn(driver, "exec").mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
let server: ReturnType<typeof startServer>;
let base = "", cookie = "";
beforeAll(async () => {
  config.port = 0;
  config.password = "agent-context-api-test-password";
  server = startServer();
  base = `http://localhost:${server.port}`;
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ password: config.password }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
});
afterAll(() => {
  updateSettings({ contextCompactPercent: 70 });
  exec.mockRestore();
  server.stop(true);
  rmSync(historyRoot(), { recursive: true, force: true });
});

const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, {
    method, headers: { cookie, origin: base, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() as any };
};

describe("/api/projects/:id/agent-context", () => {
  test("needs a session", async () => {
    expect((await fetch(`${base}/api/projects/${project}/agent-context`)).status).toBe(401);
    expect((await fetch(`${base}/api/projects/${project}/agent-context/compact`, { method: "POST" })).status).toBe(401);
  });

  test("reports the conversation's context usage and threshold", async () => {
    const r = await call("GET", `/api/projects/${project}/agent-context`);
    expect(r.status).toBe(200);
    expect(r.body.running).toBe(true);
    expect(r.body.threshold).toBe(70);
    expect(r.body.sessions).toEqual([expect.objectContaining({
      tool: "claude", id: ID, tokens: 780_000, contextWindow: 1_000_000,
    })]);
    expect(r.body.sessions[0].percent).toBeCloseTo(78, 5);
  });

  test("404s an unknown project", async () => {
    expect((await call("GET", "/api/projects/nope/agent-context")).status).toBe(404);
  });

  test("uses the configured threshold and clamps it to 40..95", async () => {
    try {
      const low = await call("PUT", "/api/settings", { contextCompactPercent: 10 });
      expect(low.body.contextCompactPercent).toBe(40);
      expect((await call("GET", `/api/projects/${project}/agent-context`)).body.threshold).toBe(40);

      const high = await call("PUT", "/api/settings", { contextCompactPercent: 100 });
      expect(high.body.contextCompactPercent).toBe(95);
      expect((await call("GET", `/api/projects/${project}/agent-context`)).body.threshold).toBe(95);

      const saved = await call("PUT", "/api/settings", { contextCompactPercent: 85 });
      expect(saved.body.contextCompactPercent).toBe(85);
      expect((await call("GET", `/api/projects/${project}/agent-context`)).body.threshold).toBe(85);
    } finally {
      updateSettings({ contextCompactPercent: 70 });
    }
  });

  test("refuses to compact a conversation the project does not own", async () => {
    const r = await call("POST", `/api/projects/${project}/agent-context/compact`, {
      tool: "claude", sessionId: "88888888-8888-4888-8888-888888888888",
    });
    expect(r.status).toBe(404);
    expect(r.body.error).toMatch(/not found in this project/);
  });
});
