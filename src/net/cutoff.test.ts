import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import net from "node:net";
import { config } from "../config";
import { db } from "../db";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { isCutOff, setCutoff } from "./cutoff";
import { listPending, requestApproval, resolveApproval } from "./approvals";
import { recentRequests, subscribe, type PendingView } from "./events";
import { createRule, deleteRule } from "./rules";
import { startProxy, stopProxy } from "./proxy";

const A = makeProject("cut-a");

describe("setCutoff", () => {
  test("persists on the project row and reads back", () => {
    expect(isCutOff(A)).toBe(false);
    setCutoff(A, true);
    expect(isCutOff(A)).toBe(true);
    expect(db.query("SELECT net_cutoff FROM projects WHERE id=?").get(A)).toEqual({ net_cutoff: 1 });
    setCutoff(A, false);
    expect(isCutOff(A)).toBe(false);
  });

  test("cutting off denies the project's held approvals and tells the live view", async () => {
    const seen: string[] = [];
    const off = subscribe(A, (ev) => { if (ev.type === "cutoff") seen.push(`cutoff:${ev.on}`); if (ev.type === "pending-resolved") seen.push(`resolved:${ev.reason}`); });
    const held = requestApproval({ projectId: A, host: "held.example", method: "GET", scheme: "https", path: "/" });
    setCutoff(A, true);
    expect(await held).toBe("block");
    expect(listPending(A)).toEqual([]);
    expect(seen).toEqual(["resolved:network cut off", "cutoff:true"]);
    off();
    setCutoff(A, false);
  });

  test("unknown or destroyed projects are refused; no project is never cut off", () => {
    expect(() => setCutoff("nope", true)).toThrow(/not found/);
    const D = makeProject("cut-gone", "destroyed");
    expect(() => setCutoff(D, true)).toThrow(/not found/);
    expect(isCutOff(null)).toBe(false);
  });
});

// The real proxy, over TCP, with the stub VM at 127.0.0.1. A cut-off VM is
// refused before any upstream lookup, so no network is needed.
describe("proxy with the network cut off", () => {
  const P = makeProject("cut-proxy");
  let list: ReturnType<typeof spyOn>;
  beforeAll(async () => {
    list = spyOn(getDriver(), "list").mockResolvedValue([
      { ref: "sadbox-proj-cut-proxy", state: "running", address: "127.0.0.1" },
    ]);
    config.proxyPort = 20000 + Math.floor(Math.random() * 20000);
    config.proxyHost = "127.0.0.1";
    await startProxy();
    await Bun.sleep(200);
  });
  afterAll(() => { list.mockRestore(); setCutoff(P, false); stopProxy(); });

  /** Send one raw request head to the proxy, return the status line it answers with. */
  const ask = (head: string) => new Promise<string>((resolve, reject) => {
    const s = net.connect(config.proxyPort, "127.0.0.1", () => s.write(head));
    let buf = "";
    s.on("data", (d) => { buf += d; if (buf.includes("\r\n")) { s.destroy(); resolve(buf.split("\r\n")[0]); } });
    s.on("error", reject);
    // 8 s, not 3: where openssl cannot backdate a leaf (Ubuntu's 3.0, macOS's
    // LibreSSL) the proxy holds the first HTTPS host until the cert is 5 s old
    setTimeout(() => { s.destroy(); resolve(buf.split("\r\n")[0] || "(no answer)"); }, 8000);
  });

  test("CONNECT is refused before any tunnel opens, and logged", async () => {
    setCutoff(P, true);
    expect(await ask("CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n")).toBe("HTTP/1.1 403 Forbidden");
    expect(recentRequests(P).at(-1)).toMatchObject({ host: "api.github.com", status: 403, decision: "blocked", error: "network is cut off for this VM" });
  });

  test("plain http is refused too", async () => {
    setCutoff(P, true);
    expect(await ask("GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n")).toBe("HTTP/1.1 403 Forbidden");
    expect(recentRequests(P).at(-1)).toMatchObject({ host: "example.com", path: "/", status: 403 });
  });

  test("the vault and Claude token endpoints are refused too", async () => {
    setCutoff(P, true);
    expect(await ask("GET http://vault.sadbox.internal/v1/ HTTP/1.1\r\nHost: vault.sadbox.internal\r\n\r\n"))
      .toBe("HTTP/1.1 403 Forbidden");
    expect(recentRequests(P).at(-1)).toMatchObject({ host: "vault.sadbox.internal", status: 403, error: "network is cut off for this VM" });
    expect(await ask("POST http://platform.claude.com/v1/oauth/token HTTP/1.1\r\nHost: platform.claude.com\r\nContent-Length: 0\r\n\r\n"))
      .toBe("HTTP/1.1 403 Forbidden");
  });

  test("switched back on, the tunnel opens again", async () => {
    setCutoff(P, false);
    expect(await ask("CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n")).toBe("HTTP/1.1 200 Connection Established");
  });

  test("a malformed vault path is a 400 and the proxy keeps serving", async () => {
    setCutoff(P, false);
    expect(await ask("GET http://vault.sadbox.internal/v1/%ZZ HTTP/1.1\r\nHost: vault.sadbox.internal\r\nConnection: close\r\n\r\n"))
      .toBe("HTTP/1.1 400 Bad Request");
    expect(await ask("GET http://vault.sadbox.internal/v1/ HTTP/1.1\r\nHost: vault.sadbox.internal\r\nConnection: close\r\n\r\n"))
      .toBe("HTTP/1.1 200 OK");
  });

  test("path rules match the canonical path, not dot-segment traversal", async () => {
    setCutoff(P, false);
    const rule = createRule({ scope: "global", action: "block", host: "path-test.example", path: "/admin*" });
    try {
      expect(await ask("GET http://path-test.example/safe/../admin HTTP/1.1\r\nHost: path-test.example\r\nConnection: close\r\n\r\n"))
        .toBe("HTTP/1.1 403 Forbidden");
      expect(recentRequests(P).at(-1)).toMatchObject({ host: "path-test.example", path: "/admin", status: 403, decision: "blocked" });
    } finally {
      deleteRule(rule.id);
    }
  });

  test("a malformed request path is rejected before rules or the upstream", async () => {
    setCutoff(P, false);
    expect(await ask("GET http://example.com/%ZZ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n"))
      .toBe("HTTP/1.1 400 Bad Request");
    expect(recentRequests(P).at(-1)).toMatchObject({ host: "example.com", status: 400, decision: "blocked", error: "bad request path" });
  });

  test("query strings are redacted from approval prompts and request logs", async () => {
    setCutoff(P, false);
    const pending = Promise.withResolvers<PendingView>();
    const unsub = subscribe(P, (ev) => { if (ev.type === "pending") pending.resolve(ev.pending); });
    const answered = Promise.withResolvers<void>();
    const s = net.connect(config.proxyPort, "127.0.0.1", () => {
      s.write("GET http://93.184.216.34/items?token=super-secret-value HTTP/1.1\r\nHost: 93.184.216.34\r\n\r\n");
    });
    s.on("error", () => {});
    try {
      const p = await pending.promise;
      expect(p.path).toBe("/items?token=…");
      expect(JSON.stringify(p)).not.toContain("super-secret-value");
      s.once("data", () => answered.resolve());
      resolveApproval(p.id, "block", "once");
      await answered.promise;
      const last = recentRequests(P).at(-1)!;
      expect(last.path).toBe("/items?token=…");
      expect(JSON.stringify(last)).not.toContain("super-secret-value");
    } finally { s.destroy(); unsub(); }
  });
});
