// The container driver's fast path, without a container VM: a fake agent
// client stands in for the Go agent on the published socket. The real agent is
// exercised in src/driver/agent.test.ts and test/container-fast.it.ts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../config";
import type { AgentClient } from "./agent";
import type { ByteStream, TerminalHandle } from "./types";
import { __resetAgentsForTest, __setAgentForTest, containerDriver as driver } from "./container";

const REF = "sadbox-agent-test";
const enc = new TextEncoder();

function fakeStream(data = "stream"): ByteStream {
  let onData: (c: Uint8Array) => void = () => {};
  let onClose = () => {};
  queueMicrotask(() => { onData(enc.encode(data)); onClose(); });
  return { write() {}, end() {}, kill() {}, onData(cb) { onData = cb; }, onClose(cb) { onClose = cb; } };
}
function fakeTerminal(data = "term"): TerminalHandle {
  let onData: (c: Uint8Array) => void = () => {};
  let onExit = () => {};
  queueMicrotask(() => { onData(enc.encode(data)); onExit(); });
  return { write() {}, resize() {}, kill() {}, onData(cb) { onData = cb; }, onExit(cb) { onExit = cb; } };
}

function fakeAgent(over: Partial<AgentClient> = {}): AgentClient {
  return {
    ping: async () => ({ agent: "test", protocol: 1, pid1: false, uptimeMs: 0, kernel: "test", machine: "arm64" }),
    poweroff: async () => {},
    exec: async () => ({ exitCode: 0, stdout: "agent", stderr: "" }),
    execWithStdin: async () => ({ exitCode: 0, stdout: "agent-stdin", stderr: "" }),
    execCaptureBytes: async () => ({ exitCode: 0, stdout: enc.encode("agent-bytes") }),
    stream: () => fakeStream(),
    terminal: () => fakeTerminal(),
    mount: async () => {},
    connect: async () => { throw new Error("not used"); },
    ...over,
  } as AgentClient;
}

const before = config.fastExec;
beforeEach(() => { config.fastExec = true; __resetAgentsForTest(); });
afterEach(() => { config.fastExec = before; __resetAgentsForTest(); });

describe("the container driver's fast path", () => {
  test("exec goes through a ready agent", async () => {
    let seen: string[] = [];
    __setAgentForTest(REF, fakeAgent({ exec: async (cmd) => { seen = cmd; return { exitCode: 0, stdout: "agent", stderr: "" }; } }));
    const r = await driver.exec(REF, ["sh", "-c", "id -un"]);
    expect(r.stdout).toBe("agent");
    expect(seen).toEqual(["sh", "-c", "id -un"]);
  });

  test("exec falls back to the CLI when the agent reports it is unreachable", async () => {
    __setAgentForTest(REF, fakeAgent({ exec: async () => ({ exitCode: 255, stdout: "", stderr: "cannot reach the agent: gone" }) }));
    const r = await driver.exec(REF, ["sh", "-c", "cd /home/agent/workdir && echo CLI"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("CLI");
  });

  test("fast exec off ignores a ready agent", async () => {
    config.fastExec = false;
    __setAgentForTest(REF, fakeAgent({ exec: async () => ({ exitCode: 0, stdout: "agent", stderr: "" }) }));
    const r = await driver.exec(REF, ["sh", "-c", "cd /home/agent/workdir && echo CLI"]);
    expect(r.stdout).toContain("CLI");
  });

  test("execWithStdin does not replay a stream that the agent may have consumed", async () => {
    __setAgentForTest(REF, fakeAgent({ execWithStdin: async () => { throw new Error("agent hung up"); } }));
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode("data")); c.close(); } });
    await expect(driver.execWithStdin(REF, "cat", stream)).rejects.toThrow();
  });

  test("execWithStdin falls back to the CLI for replayable input", async () => {
    __setAgentForTest(REF, fakeAgent({ execWithStdin: async () => { throw new Error("agent hung up"); } }));
    const r = await driver.execWithStdin(REF, "cd /home/agent/workdir && cat", enc.encode("x"));
    expect(r.exitCode).toBe(0);
  });

  test("execCaptureBytes retries a lost stream once, then falls back to the CLI", async () => {
    let attempts = 0;
    __setAgentForTest(REF, fakeAgent({
      execCaptureBytes: async () => {
        attempts++;
        if (attempts === 1) throw new Error("the agent hung up");
        return { exitCode: 0, stdout: enc.encode("agent-retry") };
      },
    }));
    const r = await driver.execCaptureBytes(REF, "cd /home/agent/workdir && printf x");
    expect(new TextDecoder().decode(r.stdout)).toBe("agent-retry");
    expect(attempts).toBe(2);

    __setAgentForTest(REF, fakeAgent({ execCaptureBytes: async () => { throw new Error("the agent hung up"); } }));
    const cli = await driver.execCaptureBytes(REF, "cd /home/agent/workdir && echo CLI");
    expect(new TextDecoder().decode(cli.stdout)).toContain("CLI");
  });

  test("stats come from the agent's /proc read", async () => {
    __setAgentForTest(REF, fakeAgent({
      exec: async () => ({
        exitCode: 0,
        stdout: "cpu=1000\nclk=100\nmem_total=1000000\nmem_avail=400000\ndisk_read=10\ndisk_write=20\nnet_rx=100\nnet_tx=200\nprocs=7",
        stderr: "",
      }),
    }));
    const s = await driver.stats(REF, 5_000);
    expect(s?.cpuUsageUsec).toBe(10_000_000);
    expect(s?.memoryUsageBytes).toBe(600_000 * 1024);
    expect(s?.numProcesses).toBe(7);
    expect(s?.blockReadBytes).toBe(5_120);
    expect(s?.networkRxBytes).toBe(100);
  });

  test("stream and terminal use the agent when it is ready", async () => {
    __setAgentForTest(REF, fakeAgent());
    const streamed: string[] = [];
    const st = driver.stream(REF, "printf hi");
    st.onData((c) => streamed.push(new TextDecoder().decode(c)));
    await new Promise<void>((res) => st.onClose(res));
    expect(streamed.join("")).toBe("stream");

    const term = driver.terminal(REF, ["sh"], { cols: 80, rows: 24 });
    const seen: string[] = [];
    term.onData((c) => seen.push(new TextDecoder().decode(c)));
    await new Promise<void>((res) => term.onExit(() => res()));
    expect(seen.join("")).toBe("term");
  });

  test("ping goes through the agent", async () => {
    let pinged = 0;
    __setAgentForTest(REF, fakeAgent({ ping: async () => { pinged++; return { agent: "test", protocol: 1, pid1: false, uptimeMs: 0, kernel: "test", machine: "arm64" }; } }));
    expect(await driver.ping(REF, 1_000)).toBe(true);
    expect(pinged).toBe(1);
  });

  test("terminal reconnects after the agent connection drops", async () => {
    const second = fakeAgent({ terminal: () => fakeTerminal("reattached") });
    __setAgentForTest(REF, fakeAgent({
      terminal: () => {
        let onExit: (info?: { error?: string }) => void = () => {};
        const t: TerminalHandle = {
          write() {}, resize() {}, kill() {}, onData() {},
          onExit(cb) { onExit = cb; },
        };
        // the stale connection fails; before the retry timer fires the driver
        // can reach the restarted agent again
        queueMicrotask(() => {
          onExit({ error: "the agent hung up" });
          __setAgentForTest(REF, second);
        });
        return t;
      },
    }));
    const chunks: string[] = [];
    const term = driver.terminal(REF, ["tmux", "new-session", "-A", "-s", "main"], { cols: 80, rows: 24 });
    term.onData((c) => chunks.push(new TextDecoder().decode(c)));
    await new Promise<void>((res) => term.onExit(() => res()));
    expect(chunks.join("")).toBe("reattached");
  });

  test("ping re-establishes a connection when the agent has died", async () => {
    // the agent refuses pings, but the VM itself still answers the CLI
    __setAgentForTest(REF, fakeAgent({ ping: async () => { throw new Error("the agent hung up"); } }));
    expect(await driver.ping(REF, 1_000)).toBe(true);
  });
});
