import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import net from "node:net";
import type { IncomingMessage } from "node:http";
import { config } from "../config";
import { getDriver } from "../driver";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { checkHandshake, startProxy, stopProxy } from "./proxy";
import { recentRequests } from "./events";
import { setWsGrant } from "./wsgrant";
import { setFlag } from "../core/flags";

/** A request-shaped object for the pure handshake check. */
function req(headers: Record<string, string | string[]>, over: Partial<IncomingMessage> = {}): IncomingMessage {
  const rawHeaders: string[] = [];
  const lower: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    for (const one of Array.isArray(v) ? v : [v]) {
      rawHeaders.push(k, one);
      lower[k.toLowerCase()] = Array.isArray(v) ? v : one;
    }
  }
  return {
    method: "GET", httpVersion: "1.1", url: "/ws", headers: lower, rawHeaders, ...over,
  } as unknown as IncomingMessage;
}

const VALID = {
  Host: "api.example:443",
  Connection: "Upgrade",
  Upgrade: "websocket",
  "Sec-WebSocket-Version": "13",
  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
};

describe("the WebSocket handshake check", () => {
  test("accepts exactly one websocket upgrade with a matching Host", () => {
    const r = checkHandshake(req(VALID), "/ws", "api.example", 443);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.headers.upgrade).toBe("websocket");
      expect(r.headers.connection).toBe("Upgrade");
    }
  });

  test("refuses a different Host or port than the CONNECT target", () => {
    expect(checkHandshake(req(VALID), "/ws", "other.example", 443)).toMatchObject({ ok: false, status: 400 });
    expect(checkHandshake(req(VALID), "/ws", "api.example", 8443)).toMatchObject({ ok: false, status: 400 });
  });

  test("refuses any other upgrade token, a missing Connection token, or a wrong version", () => {
    expect(checkHandshake(req({ ...VALID, Upgrade: "h2c" }), "/ws", "api.example", 443)).toMatchObject({ ok: false });
    expect(checkHandshake(req({ ...VALID, Connection: "keep-alive" }), "/ws", "api.example", 443)).toMatchObject({ ok: false });
    expect(checkHandshake(req({ ...VALID, "Sec-WebSocket-Version": "8" }), "/ws", "api.example", 443))
      .toMatchObject({ ok: false, status: 426 });
  });

  test("refuses duplicate security headers, a body, and a non-GET", () => {
    expect(checkHandshake(req({ ...VALID, Host: ["api.example", "other.example"] }), "/ws", "api.example", 443))
      .toMatchObject({ ok: false });
    expect(checkHandshake(req({ ...VALID, "Content-Length": "1" }), "/ws", "api.example", 443)).toMatchObject({ ok: false });
    expect(checkHandshake(req({ ...VALID, "Transfer-Encoding": "chunked" }), "/ws", "api.example", 443)).toMatchObject({ ok: false });
    expect(checkHandshake(req(VALID, { method: "POST" }), "/ws", "api.example", 443)).toMatchObject({ ok: false });
  });

  test("refuses a malformed key", () => {
    expect(checkHandshake(req({ ...VALID, "Sec-WebSocket-Key": "nope" }), "/ws", "api.example", 443)).toMatchObject({ ok: false });
  });
});

describe("the proxy refuses a plaintext ws handshake, and says why", () => {
  const P = makeProject("ws-plain");
  let list: ReturnType<typeof spyOn>;
  beforeAll(async () => {
    list = spyOn(getDriver(), "list").mockResolvedValue([
      { ref: "sadbox-proj-ws-plain", state: "running", address: "127.0.0.1" },
    ]);
    config.proxyPort = 20000 + Math.floor(Math.random() * 20000);
    config.proxyHost = "127.0.0.1";
    setFlag("wsEgress", true);
    await startProxy();
    setWsGrant(P, 15);
    await Bun.sleep(250);
  });
  afterAll(() => { list.mockRestore(); setFlag("wsEgress", false); stopProxy(); });

  test("a ws:// upgrade is 403 wss (TLS) and is logged with protocol ws", async () => {
    const status = await new Promise<string>((resolve, reject) => {
      const s = net.connect(config.proxyPort, "127.0.0.1", () => {
        s.write(
          "GET http://api.example/ws HTTP/1.1\r\nHost: api.example\r\n" +
          "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        );
      });
      let buf = "";
      s.on("data", (d) => {
        buf += d;
        if (buf.includes("\r\n\r\n")) { s.destroy(); resolve(buf.split("\r\n")[0]); }
      });
      s.on("error", reject);
      setTimeout(() => { s.destroy(); resolve(buf); }, 5_000);
    });
    expect(status).toContain("403");
    const last = recentRequests(P).at(-1);
    expect(last).toMatchObject({ protocol: "ws", status: 403, decision: "blocked" });
    expect(last?.error).toContain("wss");
  });

  test("an ordinary HTTP request still reaches the normal path", async () => {
    const status = await new Promise<string>((resolve) => {
      const s = net.connect(config.proxyPort, "127.0.0.1", () => {
        s.write("GET http://127.0.0.1:1/ HTTP/1.1\r\nHost: 127.0.0.1:1\r\nConnection: close\r\n\r\n");
      });
      let buf = "";
      s.on("data", (d) => { buf += d; });
      s.on("close", () => resolve(buf.split("\r\n")[0]));
      s.on("error", () => resolve(buf.split("\r\n")[0]));
      setTimeout(() => { s.destroy(); resolve(buf.split("\r\n")[0]); }, 5_000);
    });
    expect(status).toMatch(/HTTP\/1\.1 (403|502)/);
  });
});
