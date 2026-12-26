// A-02: the guest relay. The guest program (bridge.js) is run here as an
// ordinary Bun process on a temp unix socket, the part a VM would run; the
// host side is driven through a fake agent, so no VM is needed.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../config";
import type { AgentClient } from "../driver/agent";
import type { ByteStream, TerminalHandle } from "../driver/types";
import { __resetAgentsForTest, __setAgentForTest } from "../driver/container";
import { bridgeStartScript, ensureGuestTools, guestBridgeProgram, guestToolsScript, relayRestartScript, relayStartScript } from "./guest";
import { forgetGuestBridge, openGuestTunnel } from "./bridge";

const REF = "sadbox-relay-test";
const enc = new TextEncoder();
const dirs: string[] = [];
const procs: { kill(): void }[] = [];
const servers: net.Server[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) { try { s.close(); } catch {} }
  for (const p of procs.splice(0)) { try { p.kill(); } catch {} }
  for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
  forgetGuestBridge(REF);
  __resetAgentsForTest();
});

/** The guest relay, as the VM runs it: bridge.js on a temp unix socket. */
async function startRelay(max = 16): Promise<{ sock: string }> {
  const dir = mkdtempSync(join(tmpdir(), "sadbox-relay-"));
  dirs.push(dir);
  const sock = join(dir, "bridge.sock");
  const js = join(dir, "bridge.js");
  writeFileSync(js, guestBridgeProgram);
  procs.push(Bun.spawn([process.execPath, js, sock, String(max)], { stdout: "ignore", stderr: "ignore" }));
  for (let i = 0; i < 300 && !existsSync(sock); i++) await Bun.sleep(10);
  if (!existsSync(sock)) throw new Error("the relay did not start");
  return { sock };
}

/** A TCP server that echoes what it is sent, on 127.0.0.1 (or ::1). */
function echoServer(host = "127.0.0.1"): Promise<{ port: number }> {
  return new Promise((resolve, reject) => {
    const s = net.createServer((c) => { c.pipe(c); });
    servers.push(s);
    s.once("error", reject);
    s.listen(0, host, () => resolve({ port: (s.address() as net.AddressInfo).port }));
  });
}

const waitFor = async (ok: () => boolean, ms = 3000) => {
  for (let i = 0; i < ms / 10; i++) { if (ok()) return; await Bun.sleep(10); }
  throw new Error("timed out");
};

/** Open a carrier, send the port header and some bytes, read until close. */
function exchange(sock: string, header: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock, () => { c.write(header + payload); c.end(); });
    const out: Buffer[] = [];
    c.on("data", (d) => out.push(Buffer.from(d)));
    c.on("close", () => resolve(Buffer.concat(out).toString()));
    c.on("error", () => {}); // a refused/closed carrier is an empty answer
    c.setTimeout(3000, () => { c.destroy(); reject(new Error("timed out")); });
  });
}

function fakeAgent(over: Partial<AgentClient> = {}): AgentClient {
  return {
    ping: async () => ({ agent: "test", protocol: 1, pid1: false, uptimeMs: 0, kernel: "test", machine: "arm64" }),
    poweroff: async () => {},
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    execWithStdin: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    execCaptureBytes: async () => ({ exitCode: 0, stdout: new Uint8Array() }),
    stream: () => { throw new Error("the old bridge was used"); },
    terminal: () => ({ write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) as TerminalHandle,
    mount: async () => {},
    connect: async () => { throw new Error("no relay"); },
    ...over,
  } as AgentClient;
}

const before = config.fastExec;
beforeEach(() => { config.fastExec = true; __resetAgentsForTest(); forgetGuestBridge(REF); });
afterEach(() => { config.fastExec = before; });

describe("the guest relay program", () => {
  test("its socket is private to root and the host's root processes use the root-owned Bun", async () => {
    const { sock } = await startRelay();
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(relayStartScript()).toContain(config.guestRelayBun);
    expect(bridgeStartScript()).toContain(config.guestRelayBun);
    expect(guestToolsScript()).toContain(`chown root:root`);
    expect(guestToolsScript()).not.toContain(`exec ${config.guestBun} `);
    expect(guestToolsScript()).not.toContain(`cp /home/agent/.bun/bin/bun`);
    expect(guestToolsScript()).toContain(`[ ! -x ${config.guestRelayBun} ]`);
    expect(relayRestartScript()).toContain(`pkill -f "^${config.guestBun} ${config.guestToolsDir}/relay.js "`);
    expect(relayRestartScript()).toContain(`pkill -f "^${config.guestRelayBun} ${config.guestToolsDir}/relay.js "`);
    expect(bridgeStartScript()).toContain(`pkill -f "^${config.guestBun} ${config.guestToolsDir}/bridge.js "`);
  });

  test("refuses to install tools when the trusted root Bun is missing and no base image can supply it", async () => {
    const trusted = join(process.env.SADBOX_TEST_GUEST_TOOLS!, "bun");
    const backup = `${trusted}.bak`;
    const savedDocker = process.env.SADBOX_DOCKER_BIN;
    renameSync(trusted, backup);
    process.env.SADBOX_DOCKER_BIN = join(tmpdir(), "sadbox-no-docker-bin");
    try {
      await expect(ensureGuestTools(`${REF}-missing-bun`)).rejects.toThrow(/root-owned Bun is missing/);
    } finally {
      if (savedDocker === undefined) delete process.env.SADBOX_DOCKER_BIN;
      else process.env.SADBOX_DOCKER_BIN = savedDocker;
      renameSync(backup, trusted);
    }
  });

  test("repairs a legacy VM's missing root Bun from the current base image", async () => {
    const trusted = join(process.env.SADBOX_TEST_GUEST_TOOLS!, "bun");
    const backup = `${trusted}.bak`;
    const dir = mkdtempSync(join(tmpdir(), "sadbox-fake-docker-"));
    dirs.push(dir);
    const docker = join(dir, "docker");
    writeFileSync(docker, "#!/bin/sh\nprintf '\\177ELFlegacy-bun'\n");
    chmodSync(docker, 0o755);
    const savedDocker = process.env.SADBOX_DOCKER_BIN;
    renameSync(trusted, backup);
    process.env.SADBOX_DOCKER_BIN = docker;
    try {
      await ensureGuestTools(`${REF}-legacy-bun`);
      expect(readFileSync(trusted, "utf8")).toBe("\x7fELFlegacy-bun");
    } finally {
      if (savedDocker === undefined) delete process.env.SADBOX_DOCKER_BIN;
      else process.env.SADBOX_DOCKER_BIN = savedDocker;
      rmSync(trusted, { force: true });
      renameSync(backup, trusted);
    }
  });

  test("splices both ways to a port on the guest's loopback", async () => {
    const { sock } = await startRelay();
    const app = await echoServer();
    // two round trips on one carrier, like a keep-alive HTTP connection
    const out = await new Promise<string>((resolve, reject) => {
      let seen = "";
      const c = net.connect(sock, () => { c.write(`${app.port}\n`); c.write("ping"); });
      c.on("data", (d) => {
        seen += d.toString();
        if (seen === "ping") c.write("pong");
        if (seen === "pingpong") c.end();
      });
      c.on("close", () => resolve(seen));
      c.on("error", reject);
      c.setTimeout(3000, () => { c.destroy(); reject(new Error("timed out")); });
    });
    expect(out).toBe("pingpong");
  });

  test("reaches an app that only listens on IPv6 loopback", async () => {
    let app: { port: number };
    try { app = await echoServer("::1"); } catch { return; } // no IPv6 here: nothing to test
    const { sock } = await startRelay();
    expect(await exchange(sock, `${app.port}\n`, "v6")).toBe("v6");
  });

  test("closes a carrier that names no usable port", async () => {
    const { sock } = await startRelay();
    for (const header of ["0\n", "70000\n", "http\n", "\n"]) {
      expect(await exchange(sock, header, "never")).toBe("");
    }
  });

  test("refuses connections past its cap", async () => {
    const { sock } = await startRelay(1);
    const app = await echoServer();
    const first = net.connect(sock);
    await new Promise<void>((r) => first.on("connect", () => r()));
    const second = net.connect(sock);
    const closed = await new Promise<boolean>((r) => {
      second.on("close", () => r(true));
      second.on("error", () => {});
      setTimeout(() => r(false), 1000);
    });
    expect(closed).toBe(true);
    first.destroy();
    expect(app.port).toBeGreaterThan(0);
  });
});

describe("the host side", () => {
  test("uses the agent's relay and runs nothing in the guest", async () => {
    const { sock } = await startRelay();
    const app = await echoServer();
    const commands: string[][] = [];
    __setAgentForTest(REF, fakeAgent({
      connect: async (path) => { expect(path).toBe(config.guestBridgeSocket); return net.connect(sock); },
      exec: async (cmd) => { commands.push(cmd); return { exitCode: 0, stdout: "", stderr: "" }; },
    }));

    const tunnel = await openGuestTunnel(REF, app.port);
    const out: string[] = [];
    tunnel.onData((c) => out.push(new TextDecoder().decode(c)));
    tunnel.write(enc.encode("hello"));
    await waitFor(() => out.join("") === "hello");
    tunnel.end();
    await new Promise<void>((r) => tunnel.onClose(r));
    expect(commands).toEqual([]);
  });

  test("starts the relay when it is not answering, then uses it", async () => {
    const app = await echoServer();
    let relay: { sock: string } | null = null;
    const commands: string[][] = [];
    __setAgentForTest(REF, fakeAgent({
      connect: async () => {
        if (!relay) throw new Error("connection refused");
        return net.connect(relay.sock);
      },
      exec: async (cmd) => {
        commands.push(cmd);
        if (cmd[1] === "-c" && cmd[2]?.includes("bridge.js")) {
          relay = await startRelay();
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    }));

    const tunnel = await openGuestTunnel(REF, app.port);
    const out: string[] = [];
    tunnel.onData((c) => out.push(new TextDecoder().decode(c)));
    tunnel.write(enc.encode("started"));
    await waitFor(() => out.join("") === "started");
    tunnel.kill();
    expect(commands.some((c) => c.join(" ").includes("bridge.js"))).toBe(true);
  });

  test("falls back to the exec bridge when the driver has no guest socket", async () => {
    config.fastExec = false; // the container driver's no-agent path
    const ref = `${REF}-cli`; // its own ref: the tool-install cache is per VM
    await ensureGuestTools(ref); // the fallback runs connect.js from the guest tools
    const app = await echoServer();
    const tunnel: ByteStream = await openGuestTunnel(ref, app.port);
    const out: string[] = [];
    tunnel.onData((c) => out.push(new TextDecoder().decode(c)));
    tunnel.write(enc.encode("cli"));
    tunnel.end();
    await waitFor(() => out.join("") === "cli");
    tunnel.kill();
  });
});
