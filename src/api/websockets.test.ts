// The per-project outbound-WebSocket grant over the real API, and the rule
// shape it needs. The data plane is tested in net/wsproxy.it.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../config";
import { makeProject } from "../../test/helpers";
import { purgeProjectNet } from "../net/rules";
import { startServer } from "./http";

const A = makeProject("wsapi-a");
const original = config.wsEgress;
const originalMax = config.wsMaxMin;
let server: ReturnType<typeof startServer>;
let base = "";
let cookie = "";

beforeAll(async () => {
  config.port = 0;
  config.password = "ws-api-test-password";
  config.wsEgress = true;
  config.wsMaxMin = 60;
  server = startServer();
  base = `http://localhost:${server.port}`;
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ password: config.password }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
});
afterEach(() => { purgeProjectNet(A); });
afterAll(() => {
  purgeProjectNet(A);
  config.wsEgress = original;
  config.wsMaxMin = originalMax;
  server.stop(true);
});

const call = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", cookie, origin: base, ...(init.headers ?? {}) },
  });

describe("the WebSocket grant API", () => {
  test("the details expose the capability and no grant before one is set", async () => {
    const d = await (await call(`/api/projects/${A}/details`)).json();
    expect(d.ws_available).toBe(true);
    expect(d.ws_egress_until).toBeNull();
  });

  test("enabling clamps to the cap, and 0 revokes", async () => {
    const on = await (await call(`/api/projects/${A}/network`, {
      method: "PUT", body: JSON.stringify({ wsMinutes: 120 }),
    })).json();
    expect(on.wsUntil).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(on.wsUntil).toBeLessThanOrEqual(Date.now() + 60 * 60_000 + 1_000);

    const list = await (await call(`/api/projects/${A}/ws`)).json();
    expect(list).toMatchObject({ available: true, until: on.wsUntil, sockets: [] });

    const off = await (await call(`/api/projects/${A}/network`, {
      method: "PUT", body: JSON.stringify({ wsMinutes: 0 }),
    })).json();
    expect(off.wsUntil).toBeNull();
  });

  test("a WS allow needs an exact host and an expiry; an HTTP rule does not", async () => {
    const ok = await call(`/api/projects/${A}/net/rules`, {
      method: "POST",
      body: JSON.stringify({
        action: "allow", host: "rt.example", protocol: "ws",
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      }),
    });
    expect(ok.status).toBe(201);
    expect((await ok.json()).protocol).toBe("ws");

    const wildcard = await call(`/api/projects/${A}/net/rules`, {
      method: "POST",
      body: JSON.stringify({
        action: "allow", host: "*", protocol: "ws",
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      }),
    });
    expect(wildcard.status).toBe(400);

    const noExpiry = await call(`/api/projects/${A}/net/rules`, {
      method: "POST", body: JSON.stringify({ action: "allow", host: "rt2.example", protocol: "ws" }),
    });
    expect(noExpiry.status).toBe(400);

    const http = await call(`/api/projects/${A}/net/rules`, {
      method: "POST", body: JSON.stringify({ action: "allow", host: "api.example" }),
    });
    expect(http.status).toBe(201);
    expect((await http.json()).protocol).toBe("http");
  });

  test("with the deployment flag off, a grant is refused", async () => {
    config.wsEgress = false;
    const r = await call(`/api/projects/${A}/network`, {
      method: "PUT", body: JSON.stringify({ wsMinutes: 15 }),
    });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain("SADBOX_WS_EGRESS");
    config.wsEgress = true;
  });
});
