// The start/stop/restart routes, including the one the Power menu uses.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../config";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { startServer } from "./http";

const A = makeProject("api-power");
let server: ReturnType<typeof startServer>;
let base = "";
let cookie = "";

beforeAll(async () => {
  config.port = 0;
  config.password = "power-api-test-password";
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

const call = (path: string, method = "POST") =>
  fetch(`${base}${path}`, {
    method, headers: { cookie, origin: base, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined,
  });

describe("/api/projects/:id power", () => {
  test("stop, start and restart all answer with the new state", async () => {
    let r = await call(`/api/projects/${A}/stop`);
    expect(r.status).toBe(200);
    expect((await r.json()).state).toBe("stopped");

    r = await call(`/api/projects/${A}/start`);
    expect(r.status).toBe(200);
    expect((await r.json()).state).toBe("running");

    r = await call(`/api/projects/${A}/restart`);
    expect(r.status).toBe(200);
    expect((await r.json()).state).toBe("running");
  });

  test("an unknown project is a refusal, not a hang", async () => {
    const r = await call(`/api/projects/nope/restart`);
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain("not found");
  });
});
