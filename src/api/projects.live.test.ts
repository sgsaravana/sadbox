// A-04: the detail view's one live stream. Pushes a resources sample on
// connect and state changes as they happen, so the page polls nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../config";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { startServer } from "./http";
import { publishState } from "../core/live";

const A = makeProject("papi-live");
let server: ReturnType<typeof startServer>;
let base = "";
let cookie = "";

beforeAll(async () => {
  config.port = 0;
  config.password = "live-api-test-password";
  server = startServer();
  base = `http://localhost:${server.port}`;
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ password: config.password }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
});

afterAll(() => {
  server.stop(true);
  db.query("DELETE FROM projects WHERE id = ?").run(A);
});

/** Open the stream, optionally fire `action` once it is connected, and read
 *  until `match` accepts an event (or 4 s pass). */
async function until(id: string, match: (ev: any) => boolean, action?: () => void, ms = 4000): Promise<any[]> {
  const ac = new AbortController();
  const r = await fetch(`${base}/api/projects/${id}/live`, {
    headers: { cookie, origin: base }, signal: ac.signal,
  });
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  const seen: any[] = [];
  let buf = "";
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    action?.();
    while (!seen.some(match)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let at: number;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        for (const line of block.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          try { seen.push(JSON.parse(line.slice(6))); } catch {}
        }
      }
    }
  } catch {}
  finally { clearTimeout(timer); try { await reader.cancel(); } catch {} ac.abort(); }
  return seen;
}

describe("/api/projects/:id/live", () => {
  test("needs a session", async () => {
    expect((await fetch(`${base}/api/projects/${A}/live`)).status).toBe(401);
  });

  test("pushes a resources sample on connect", async () => {
    const seen = await until(A, (ev) => ev.type === "resources");
    const res = seen.find((ev) => ev.type === "resources");
    expect(res).toMatchObject({ type: "resources", running: true });
    expect(res).toHaveProperty("cpuPercent");
    expect(res).toHaveProperty("diskTotalBytes");
    expect(res).toHaveProperty("state");
  });

  test("pushes a state change as it happens", async () => {
    const seen = await until(A, (ev) => ev.type === "state" && ev.state === "stopping",
      () => publishState(A, "stopping"));
    expect(seen.find((ev) => ev.type === "state" && ev.state === "stopping")).toMatchObject({ type: "state", state: "stopping" });
  }, 10_000);

  test("signing out closes an open stream", async () => {
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST", headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ password: config.password }),
    });
    const tmpCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const ac = new AbortController();
    const r = await fetch(`${base}/api/projects/${A}/live`, {
      headers: { cookie: tmpCookie, origin: base }, signal: ac.signal,
    });
    const reader = r.body!.getReader();
    await reader.read(); // the first resources sample proves the stream is live
    const out = await fetch(`${base}/api/auth/logout`, {
      method: "POST", headers: { cookie: tmpCookie, origin: base },
    });
    expect(out.status).toBe(200);
    let done = false;
    for (let i = 0; i < 10 && !done; i++) done = (await reader.read()).done;
    ac.abort();
    expect(done).toBe(true);
  }, 5_000);

  test("an unknown project is a 404", async () => {
    const r = await fetch(`${base}/api/projects/no-such-project/live`, { headers: { cookie, origin: base } });
    expect(r.status).toBe(404);
    expect((await r.json() as any).error).toMatch(/not found/);
  });
});
