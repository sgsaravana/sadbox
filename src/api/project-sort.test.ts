// Project list ordering setting and the activity that records last use.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { config } from "../config";
import { db } from "../db";
import { getDriver } from "../driver";
import { getProject } from "../core/projects";
import { updateSettings } from "../core/settings";
import { makeProject } from "../../test/helpers";
import { startServer } from "./http";

const A = "psort-a";
const B = "psort-b";
const WD = process.env.SADBOX_TEST_WORKDIR!;
let server: ReturnType<typeof startServer>;
let base = "";
let cookie = "";

beforeAll(async () => {
  config.port = 0;
  config.password = "project-sort-test-password";
  makeProject(A, "running");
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

beforeEach(() => {
  updateSettings({ projectSort: "created" });
  db.query("UPDATE projects SET last_used_at = NULL WHERE id IN (?, ?)").run(A, B);
});

afterAll(() => {
  updateSettings({ projectSort: "created" });
  server.stop(true);
  rmSync(join(WD, "psort-note.txt"), { force: true });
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

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting for the activity timestamp");
}

describe("project list sort", () => {
  test("viewing project files does not mark it used", async () => {
    expect((await call("/api/projects")).status).toBe(200);
    expect((await call(`/api/projects/${A}/files?path=`)).status).toBe(200);
    expect((await call(`/api/projects/${A}/file?path=missing.txt`)).status).toBe(404);
    expect(getProject(A)?.last_used_at).toBeNull();
  });

  test("default order is newest created", async () => {
    expect((await call("/api/settings")).body.projectSort).toBe("created");
    const listed = await call("/api/projects");
    const ids = listed.body.map((p: any) => p.id);
    expect(ids.indexOf(B)).toBeLessThan(ids.indexOf(A));
  });

  test("last-used order puts an edited project first", async () => {
    const saved = await call("/api/settings", "PUT", { projectSort: "last_used" });
    expect(saved.status).toBe(200);
    expect(saved.body.projectSort).toBe("last_used");
    expect((await call("/api/settings")).body.projectSort).toBe("last_used");

    const edited = await call(`/api/projects/${A}/file`, "PUT", {
      path: "psort-note.txt", content: "edited from the editor\n", baseHash: null,
    });
    expect(edited.status).toBe(200);
    const lastUsed = getProject(A)?.last_used_at;
    expect(lastUsed).toBeTruthy();

    const listed = await call("/api/projects");
    const ids = listed.body.map((p: any) => p.id);
    expect(ids.indexOf(A)).toBeLessThan(ids.indexOf(B));
    expect(listed.body.find((p: any) => p.id === A).last_used_at).toBe(lastUsed);
  });

  test("terminal input marks a project used; resizing does not", async () => {
    expect(getProject(A)?.last_used_at).toBeNull();
    const handle = { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} };
    const terminal = spyOn(getDriver(), "terminal").mockReturnValue(handle);
    let ws: WebSocket | undefined;
    try {
      const opened = Promise.withResolvers<void>();
      ws = new WebSocket(`ws://localhost:${server.port}/projects/${A}/term?cols=80&rows=24`, {
        headers: { cookie, origin: base },
      } as unknown as string[]);
      ws.onopen = () => opened.resolve();
      ws.onerror = () => opened.reject(new Error("terminal websocket did not open"));
      await opened.promise;

      ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
      await new Promise((r) => setTimeout(r, 30));
      expect(getProject(A)?.last_used_at).toBeNull();

      ws.send(new TextEncoder().encode("ls\r"));
      await waitFor(() => !!getProject(A)?.last_used_at);
    } finally {
      ws?.close();
      terminal.mockRestore();
    }
  }, 5_000);
});
