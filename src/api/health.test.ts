// A container or a pod probes this: no session, no database work, just "the
// supervisor is serving" — the readiness check must not sign in.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../config";
import { startServer } from "./http";

let server: ReturnType<typeof startServer>;
let base = "";

beforeAll(() => {
  config.port = 0;
  server = startServer();
  base = `http://localhost:${server.port}`;
});

afterAll(() => server.stop(true));

describe("/api/health", () => {
  test("answers without a session", async () => {
    const r = await fetch(`${base}/api/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });
});
