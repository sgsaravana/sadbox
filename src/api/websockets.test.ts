// The per-project outbound-WebSocket grant over the real API, and the rule
// shape it needs. The data plane is tested in net/wsproxy.it.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../config";
import { makeProject } from "../../test/helpers";
import { purgeProjectNet } from "../net/rules";
import { startServer } from "./http";
import { setFlag } from "../core/flags";

const A = makeProject("wsapi-a");
const originalMax = config.wsMaxMin;
let server: ReturnType<typeof startServer>;
let base = "";
let cookie = "";

beforeAll(async () => {
  config.port = 0;
  config.password = "ws-api-test-password";
  setFlag("wsEgress", true);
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
  setFlag("wsEgress", false);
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

  test("the capability is a host setting, and a grant is refused while it is off", async () => {
    const off = await call(`/api/settings`, {
      method: "PUT", body: JSON.stringify({ flags: { wsEgress: false } }),
    });
    expect(off.status).toBe(200);
    expect((await off.json()).flags.find((f: { key: string }) => f.key === "wsEgress").value).toBe(false);

    const r = await call(`/api/projects/${A}/network`, {
      method: "PUT", body: JSON.stringify({ wsMinutes: 15 }),
    });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain("Settings");

    const on = await call(`/api/settings`, {
      method: "PUT", body: JSON.stringify({ flags: { wsEgress: true } }),
    });
    expect(on.status).toBe(200);
  });

  test("an environment veto is shown and cannot be overridden", async () => {
    process.env.SADBOX_WS_EGRESS = "0";
    try {
      const got = await (await call(`/api/settings`)).json();
      const view = got.flags.find((f: { key: string }) => f.key === "wsEgress");
      expect(view).toMatchObject({ value: false, source: "environment", editable: false });
      const r = await call(`/api/settings`, {
        method: "PUT", body: JSON.stringify({ flags: { wsEgress: true } }),
      });
      expect(r.status).toBe(400);
    } finally {
      delete process.env.SADBOX_WS_EGRESS;
      setFlag("wsEgress", true);
    }
  });
});
