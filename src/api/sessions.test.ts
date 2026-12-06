// The session picker's routes: the index is read-only, opening needs a session
// this project's store knows, and both need a signed-in session.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { config } from "../config";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { historyRoot, prepareHistory } from "../core/history";
import { getProject } from "../core/projects";
import { startServer } from "./http";

const ID = "22222222-2222-4222-8222-222222222222";
const project = makeProject("sessapi");
prepareHistory(getProject(project)!);
const file = join(historyRoot(), project, "claude/projects/-home-agent-workdir", `${ID}.jsonl`);
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, [
  JSON.stringify({ type: "user", message: { role: "user", content: "API session" }, cwd: config.guestWorkdir, sessionId: ID }),
].join("\n") + "\n");

const driver = getDriver();
const exec = spyOn(driver, "exec").mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
let server: ReturnType<typeof startServer>;
let base = "", cookie = "";
beforeAll(async () => {
  config.port = 0;
  config.password = "sessions-api-test-password";
  server = startServer();
  base = `http://localhost:${server.port}`;
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ password: config.password }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
});
afterAll(() => { exec.mockRestore(); server.stop(true); });

const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, {
    method, headers: { cookie, origin: base, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() as any };
};

describe("/api/projects/:id/sessions", () => {
  test("needs a session", async () => {
    expect((await fetch(`${base}/api/projects/${project}/sessions`)).status).toBe(401);
    expect((await fetch(`${base}/api/projects/${project}/sessions/claude/${ID}`, { method: "DELETE" })).status).toBe(401);
  });

  test("lists this project's conversations", async () => {
    const r = await call("GET", `/api/projects/${project}/sessions`);
    expect(r.status).toBe(200);
    expect(r.body.projectName).toBe(`proj-${project}`);
    expect(r.body.sessions).toEqual([expect.objectContaining({ tool: "claude", id: ID, title: "API session" })]);
  });

  test("opens a known conversation and refuses an unknown one", async () => {
    const ok = await call("POST", `/api/projects/${project}/sessions/open`, { tool: "claude", sessionId: ID });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    const bad = await call("POST", `/api/projects/${project}/sessions/open`, { tool: "claude", sessionId: "33333333-3333-4333-8333-333333333333" });
    expect(bad.status).toBe(404);
    expect(bad.body.error).toMatch(/not found in this project/);
    const wrong = await call("POST", `/api/projects/${project}/sessions/open`, { tool: "nope", sessionId: ID });
    expect(wrong.status).toBe(400);
  });

  test("deletes one saved conversation", async () => {
    const delId = "55555555-5555-4555-8555-555555555555";
    const file = join(historyRoot(), project, "claude/projects/-home-agent-workdir", `${delId}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ type: "user", message: { role: "user", content: "throwaway" }, cwd: config.guestWorkdir, sessionId: delId }) + "\n");
    expect((await call("DELETE", `/api/projects/${project}/sessions/claude/${delId}`)).body).toEqual({ ok: true });
    expect(existsSync(file)).toBe(false);
    const again = await call("DELETE", `/api/projects/${project}/sessions/claude/${delId}`);
    expect(again.status).toBe(404);
    expect((await call("GET", `/api/projects/${project}/sessions`)).body.sessions.map((s: any) => s.id)).not.toContain(delId);
  });
});
