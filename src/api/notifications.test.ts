// Browser notification preferences and the app-wide approval stream over HTTP.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../config";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { requestApproval, resolveApproval } from "../net/approvals";
import { updateSettings } from "../core/settings";
import { startServer } from "./http";

const A = makeProject("notifapi");
let server: ReturnType<typeof startServer>;
let base = "";
let cookie = "";

beforeAll(async () => {
  config.port = 0;
  config.password = "notif-api-test-password";
  server = startServer();
  base = `http://localhost:${server.port}`;
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ password: config.password }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
});

afterEach(() => {
  updateSettings({ notificationsEnabled: true, notificationSound: true });
  db.run("UPDATE projects SET notify_enabled = NULL, notify_sound = NULL WHERE id = ?", [A]);
});

afterAll(() => {
  server.stop(true);
  db.query("DELETE FROM events WHERE project_id = ?").run(A);
  db.query("DELETE FROM projects WHERE id = ?").run(A);
});

const call = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(base + path, {
    ...init,
    headers: { "content-type": "application/json", cookie, origin: base, ...(init.headers ?? {}) },
  });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};

async function readStream(until: (ev: any) => boolean, onEvent?: (ev: any) => void, ms = 5000): Promise<any[]> {
  const ac = new AbortController();
  const r = await fetch(`${base}/api/notifications/stream`, {
    headers: { cookie, origin: base }, signal: ac.signal,
  });
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  const seen: any[] = [];
  let buf = "";
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    while (!seen.some(until)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let at: number;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        for (const line of block.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          try {
            const ev = JSON.parse(line.slice(6));
            seen.push(ev);
            onEvent?.(ev);
          } catch {}
        }
      }
    }
  } catch {}
  finally { clearTimeout(timer); try { await reader.cancel(); } catch {} ac.abort(); }
  return seen;
}

describe("notification settings API", () => {
  test("needs a session", async () => {
    expect((await fetch(`${base}/api/notifications`)).status).toBe(401);
    expect((await fetch(`${base}/api/projects/${A}/notifications`)).status).toBe(401);
    expect((await fetch(`${base}/api/notifications/stream`)).status).toBe(401);
  });

  test("app-wide defaults are read and saved through /api/settings", async () => {
    const before = await call("/api/settings");
    expect(before.body).toMatchObject({ notificationsEnabled: true, notificationSound: true });

    const saved = await call("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ notificationsEnabled: false, notificationSound: false }),
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ notificationsEnabled: false, notificationSound: false });
    expect((await call("/api/settings")).body).toMatchObject({ notificationsEnabled: false, notificationSound: false });
  });

  test("a project inherits app settings and can override or reset them", async () => {
    await call("/api/settings", { method: "PUT", body: JSON.stringify({ notificationsEnabled: false, notificationSound: true }) });
    const initial = await call(`/api/projects/${A}/notifications`);
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({
      defaults: { enabled: false, sound: true },
      project: { enabled: false, sound: true, overrides: { enabled: null, sound: null } },
    });

    const changed = await call(`/api/projects/${A}/notifications`, {
      method: "PUT", body: JSON.stringify({ enabled: true, sound: false }),
    });
    expect(changed.status).toBe(200);
    expect(changed.body.project).toEqual({ enabled: true, sound: false, overrides: { enabled: true, sound: false } });

    const cfg = await call("/api/notifications");
    expect(cfg.body.defaults).toEqual({ enabled: false, sound: true });
    expect(cfg.body.projects[A]).toMatchObject({ enabled: true, sound: false });

    const reset = await call(`/api/projects/${A}/notifications`, {
      method: "PUT", body: JSON.stringify({ enabled: null, sound: null }),
    });
    expect(reset.body.project).toMatchObject({ enabled: false, sound: true, overrides: { enabled: null, sound: null } });

    const bad = await call(`/api/projects/${A}/notifications`, {
      method: "PUT", body: JSON.stringify({ enabled: "nope" }),
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("true, false or null");

    expect((await call("/api/projects/no-such-project/notifications")).status).toBe(404);
    expect((await call("/api/projects/no-such-project/notifications", {
      method: "PUT", body: JSON.stringify({ enabled: true }),
    })).status).toBe(404);
  });

  test("the stream sends a snapshot, then pending and resolved approvals app-wide", async () => {
    let pendingId = "";
    let approval: Promise<"allow" | "block"> | null = null;
    const seen = await readStream(
      (ev) => ev.type === "pending-resolved" && ev.id === pendingId,
      (ev) => {
        if (ev.type === "snapshot") {
          expect(ev.projects[A]).toBe("proj-notifapi");
          approval = requestApproval({
            projectId: A, host: "notif.example", method: "GET", scheme: "https", path: "/x", tool: "curl/8",
          });
        } else if (ev.type === "pending" && ev.projectId === A) {
          pendingId = ev.pending.id;
          expect(ev.projectName).toBe("proj-notifapi");
          expect(ev.pending).toMatchObject({ projectId: A, host: "notif.example", tool: "curl/8" });
          resolveApproval(pendingId, "block", "once");
        }
      },
    );
    expect(await approval!).toBe("block");
    expect(seen.some((ev) => ev.type === "snapshot")).toBe(true);
    expect(seen.some((ev) => ev.type === "pending" && ev.projectId === A)).toBe(true);
    expect(seen.some((ev) => ev.type === "pending-resolved" && ev.id === pendingId && ev.action === "block")).toBe(true);
  }, 10_000);
});
