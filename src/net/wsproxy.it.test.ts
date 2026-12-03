// The allowed path, end to end: a real TLS WebSocket upstream, the real proxy,
// and a raw client that does CONNECT → TLS → handshake → a frame. The upstream
// certificate is signed by a CA the test trusts via SADBOX_WS_UPSTREAM_CA, so
// the proxy still verifies it (there is no "skip TLS" switch).
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { networkInterfaces } from "node:os";
import { config } from "../config";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { createRule, deleteRule } from "./rules";
import { startProxy, stopProxy } from "./proxy";
import { recentRequests } from "./events";
import { setWsGrant } from "./wsgrant";
import { setFlag } from "../core/flags";

const lanIp = Object.values(networkInterfaces()).flat()
  .find((i) => i && i.family === "IPv4" && !i.internal)?.address;

function openssl(args: string[], cwd: string): void {
  execFileSync("openssl", args, { cwd, stdio: "ignore" });
}

function maskedText(text: string): Buffer {
  const payload = Buffer.from(text);
  const mask = Buffer.from([1, 2, 3, 4]);
  const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const out = Buffer.alloc(head.length + 4 + payload.length);
  head.copy(out);
  mask.copy(out, head.length);
  for (let i = 0; i < payload.length; i++) out[head.length + 4 + i] = payload[i] ^ mask[i % 4];
  return out;
}

function parseFrame(buf: Buffer): { payload: string; rest: Buffer } | null {
  if (buf.length < 2) return null;
  let len = buf[1] & 0x7f, off = 2;
  if (len === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(2); off = 4; }
  if (buf.length < off + len) return null;
  return { payload: buf.subarray(off, off + len).toString(), rest: buf.subarray(off + len) };
}

describe.skipIf(!lanIp)("an allowed WebSocket, end to end", () => {
  const P = makeProject("ws-e2e");
  let list: ReturnType<typeof spyOn>;
  let upstream: ReturnType<typeof Bun.serve>;
  let dir = "";
  let caPath = "";
  let ruleId = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sadbox-ws-e2e-"));
    // a CA, and a certificate for the LAN address the test dials
    openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=sadbox-ws-test-ca"], dir);
    openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", `/CN=${lanIp}`], dir);
    writeFileSync(join(dir, "ext.cnf"), `subjectAltName=IP:${lanIp}\n`);
    openssl(["x509", "-req", "-in", "srv.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.crt", "-days", "1", "-extfile", "ext.cnf"], dir);
    caPath = join(dir, "ca.crt");
    config.wsUpstreamCa = caPath;

    upstream = Bun.serve({
      hostname: lanIp,
      port: 0,
      tls: { key: readFileSync(join(dir, "srv.key"), "utf8"), cert: readFileSync(join(dir, "srv.crt"), "utf8") },
      fetch(req, server) {
        if (server.upgrade(req, { data: null })) return;
        return new Response("not a websocket\n", { status: 400 });
      },
      websocket: { message(ws, msg) { ws.send(`echo:${msg}`); } },
    });

    list = spyOn(getDriver(), "list").mockResolvedValue([
      { ref: "sadbox-proj-ws-e2e", state: "running", address: "127.0.0.1" },
    ]);
    config.proxyPort = 20000 + Math.floor(Math.random() * 20000);
    config.proxyHost = "127.0.0.1";
    setFlag("wsEgress", true);
    config.wsMaxMin = 60;
    await startProxy();
    setWsGrant(P, 15);
    ruleId = createRule({
      scope: "project", projectId: P, action: "allow", host: lanIp!,
      protocol: "ws", expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    }).id;
    await Bun.sleep(250);
  });

  afterAll(() => {
    try { upstream?.stop(true); } catch {}
    list?.mockRestore();
    config.wsUpstreamCa = undefined;
    setFlag("wsEgress", false);
    stopProxy();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const readUntil = (sock: net.Socket | tls.TLSSocket, marker: string): Promise<string> =>
    new Promise((resolve, reject) => {
      let buf = "";
      const onData = (d: Buffer) => {
        buf += d.toString("latin1");
        if (buf.includes(marker)) { sock.off("data", onData); resolve(buf); }
      };
      sock.on("data", onData);
      sock.on("error", reject);
    });

  /** CONNECT through the proxy, TLS, and a valid handshake; returns the socket
   *  and any bytes that arrived after the 101. */
  async function connectWs(): Promise<{ secure: tls.TLSSocket; after: Buffer }> {
    const sock = net.connect(config.proxyPort, "127.0.0.1");
    await new Promise<void>((res, rej) => { sock.once("connect", () => res()); sock.once("error", rej); });
    sock.write(`CONNECT ${lanIp}:${upstream.port} HTTP/1.1\r\nHost: ${lanIp}:${upstream.port}\r\n\r\n`);
    const connectReply = await readUntil(sock, "\r\n\r\n");
    expect(connectReply.split("\r\n")[0]).toContain("200");

    const secure = tls.connect({ socket: sock, rejectUnauthorized: false });
    await new Promise<void>((res, rej) => { secure.once("secureConnect", () => res()); secure.once("error", rej); });
    const key = Buffer.from("0123456789abcdef").toString("base64");
    secure.write(
      `GET /ws HTTP/1.1\r\nHost: ${lanIp}:${upstream.port}\r\n` +
      "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
      `Sec-WebSocket-Key: ${key}\r\n\r\n`,
    );
    const hs = await readUntil(secure, "\r\n\r\n");
    expect(hs.split("\r\n")[0]).toContain("101");
    return { secure, after: Buffer.from(hs.slice(hs.indexOf("\r\n\r\n") + 4), "latin1") };
  }

  function readFrame(secure: tls.TLSSocket, after: Buffer, text: string): Promise<string> {
    secure.write(maskedText(text));
    let frames = after;
    return new Promise<string>((resolve, reject) => {
      const check = () => {
        const f = parseFrame(frames);
        if (f) { secure.off("data", onData); resolve(f.payload); }
      };
      const onData = (d: Buffer) => { frames = Buffer.concat([frames, d]); check(); };
      secure.on("data", onData);
      secure.on("error", reject);
      check();
    });
  }

  test("CONNECT → TLS → 101 → an echoed frame, and a settled log row", async () => {
    const { secure, after } = await connectWs();
    expect(await readFrame(secure, after, "hi")).toBe("echo:hi");
    secure.destroy();

    const row = recentRequests(P).find((r) => r.protocol === "ws");
    expect(row).toMatchObject({ status: 101, decision: "allowed" });
  });

  test("deleting the rule closes the socket immediately", async () => {
    const { secure } = await connectWs();
    deleteRule(ruleId);
    const closed = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 3_000);
      const done = () => { clearTimeout(t); resolve(true); };
      secure.once("close", done);
      secure.once("error", done);
    });
    expect(closed).toBe(true);
    await Bun.sleep(100);
    const row = recentRequests(P).filter((r) => r.protocol === "ws").at(-1);
    expect(row?.error).toBe("rule-gone");
  });
});
