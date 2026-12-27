// Project list ordering setting and the endpoint that records last use.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../config";
import { db } from "../db";
import { updateSettings } from "../core/settings";
import { makeProject } from "../../test/helpers";
import { startServer } from "./http";

const A = "psort-a";
const B = "psort-b";
let server: ReturnType<typeof startServer>;
let base = "";
let cookie = "";

beforeAll(async () => {
  config.port = 0;
  config.password = "project-sort-test-password";
  makeProject(A, "stopped");
  makeProject(B, "stopped");
  db.query("UPDATE projects SET created_at = ?, last_used_at = NULL WHERE id = ?").run("2026-01-01 00:00:00", A);
  db.query("UPDATE projects SET created_at = ?, last_used_at = NULL WHERE id = ?").run("2026-01-02 00:00:00", B);
  server = startServer();
  base = `http://localhost:${server.port}`;
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ password: config.password }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  expect(cookie).toContain("=");
});

afterAll(() => {
  updateSettings({ projectSort: "created" });
  server.stop(true);
  db.query("DELETE FROM events WHERE project_id IN (?, ?)").run(A, B);
  db.query("DELETE FROM projects WHERE id IN (?, ?)").run(A, B);
});

const call = async (path: string, method = "GET", body?: unknown) => {
  const r = await fetch(base + path, {
    method,
    headers: { cookie, origin: base, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};

describe("project list sort", () => {
  test("touching marks a project used; it needs a session", async () => {
    expect((await fetch(`${base}/api/projects/${A}/used`, { method: "POST" })).status).toBe(401);
    expect((await call(`/api/projects/nope/used`, "POST", {})).status).toBe(404);
  });

  test("default order is newest created", async () => {
    expect((await call("/api/settings")).body.projectSort).toBe("created");
    const listed = await call("/api/projects");
    const ids = listed.body.map((p: any) => p.id);
    expect(ids.indexOf(B)).toBeLessThan(ids.indexOf(A));
  });

  test("last-used order puts a touched project first", async () => {
    const saved = await call("/api/settings", "PUT", { projectSort: "last_used" });
    expect(saved.status).toBe(200);
    expect(saved.body.projectSort).toBe("last_used");
    expect((await call("/api/settings")).body.projectSort).toBe("last_used");

    const touched = await call(`/api/projects/${A}/used`, "POST", {});
    expect(touched.status).toBe(200);
    expect(touched.body.ok).toBe(true);
    expect(touched.body.last_used_at).toBeTruthy();

    const listed = await call("/api/projects");
    const ids = listed.body.map((p: any) => p.id);
    expect(ids.indexOf(A)).toBeLessThan(ids.indexOf(B));
    expect(listed.body.find((p: any) => p.id === A).last_used_at).toBe(touched.body.last_used_at);
  });
});
