// Real-machine check of the macOS fast path (A-01): create a container VM
// from the agent-bearing image and exercise exec, stdin, byte capture, stats,
// streams, a PTY, and stop/start.
//
//   SADBOX_CONTAINER_IT=1 \
//   SADBOX_BASE_IMAGE=sadbox-base:fast-it SADBOX_DATA=$PWD/.fast-it-data \
//     bun run test/container-fast.it.ts
//
// Fast exec is on by default (SADBOX_FAST_EXEC=0 would force the CLI, and the
// "fast exec is enabled" check below then fails, as it should).
//
// Needs macOS 26 + Apple's container CLI, and an image built by
// `bun run scripts/build-base-image.ts`. Not a `bun test` file: it must not use
// the stub CLI that test/setup.ts installs.
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

if (process.env.SADBOX_CONTAINER_IT !== "1") {
  console.log("skip: set SADBOX_CONTAINER_IT=1 on a macOS 26 host with `container` and the base image");
  process.exit(0);
}

process.env.SADBOX_DATA ??= mkdtempSync(join(tmpdir(), "sadbox-fast-it-"));
process.env.SADBOX_KEYCHAIN = "0";
const { config } = await import("../src/config");
const { containerDriver: driver } = await import("../src/driver/container");

const ref = "sadbox-fast-it";
const image = config.baseImage;
const failures: string[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail !== undefined ? ` — ${String(detail)}` : ""}`);
  if (!ok) failures.push(name);
};
const pct = (xs: number[], p: number) => xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(p * xs.length) - 1)]!;
const enc = new TextEncoder();

try {
  await driver.destroy(ref).catch(() => {});
  const createAt = performance.now();
  await driver.create(ref, image, { cpus: 2, memoryMB: 1024 });
  console.log(`create ${Math.round(performance.now() - createAt)} ms (${image})`);
  check("fast exec is enabled", config.fastExec, "SADBOX_FAST_EXEC=0 forces the CLI");
  check("image is ready", (await driver.inspect(ref)).state === "running");

  const sock = await driver.exec(ref, ["sh", "-c", "test -S /run/sadbox/agent.sock && echo yes"]);
  check("agent socket is listening", sock.stdout.trim() === "yes", sock);

  const who = await driver.exec(ref, ["sh", "-c", "id -un; pwd"]);
  check("exec runs as the image user in its workdir", who.stdout.trim() === "agent\n/home/agent", who.stdout);

  const stdin = await driver.execWithStdin(ref, "cat", enc.encode("fast stdin\n"));
  check("execWithStdin", stdin.stdout === "fast stdin\n", stdin);

  const bytes = await driver.execCaptureBytes(ref, "head -c 1000000 /dev/zero | tr '\\0' x");
  check("execCaptureBytes (1 MB)", bytes.exitCode === 0 && bytes.stdout.length === 1_000_000, bytes.stdout.length);

  const m0 = await driver.stats(ref, 5_000);
  check("stats has memory, processes and cumulative CPU",
    !!m0?.memoryLimitBytes && (m0?.numProcesses ?? 0) > 0 && m0?.cpuUsageUsec != null, m0);

  const term = driver.terminal(ref, ["sh", "-c", "stty size; printf pty; sleep 0.1"], { cols: 90, rows: 30 });
  let termOut = "";
  term.onData((c) => { termOut += new TextDecoder().decode(c); });
  await new Promise<void>((res) => term.onExit(() => res()));
  check("PTY output and size", termOut.includes("30 90") && termOut.includes("pty"), JSON.stringify(termOut));

  const stream = driver.stream(ref, "sh -c 'printf one; sleep 0.1; printf two'");
  let streamOut = "";
  stream.onData((c) => { streamOut += new TextDecoder().decode(c); });
  await new Promise<void>((res) => stream.onClose(res));
  check("stream", streamOut === "onetwo", JSON.stringify(streamOut));

  const times: number[] = [];
  for (let i = 0; i < 10; i++) { const t = performance.now(); await driver.exec(ref, ["true"]); times.push(performance.now() - t); }
  console.log(`exec true p50 ${pct(times, 0.5).toFixed(1)} ms, p95 ${pct(times, 0.95).toFixed(1)} ms`);
  check("exec p50 under 60 ms", pct(times, 0.5) < 60, `${pct(times, 0.5).toFixed(1)} ms`);

  await driver.stop(ref);
  await driver.start(ref);
  const after = await driver.exec(ref, ["sh", "-c", "echo after-start; test -S /run/sadbox/agent.sock && echo yes"]);
  check("exec after stop/start", after.stdout.includes("after-start") && after.stdout.includes("yes"), after);
} catch (e) {
  check("no exception", false, e instanceof Error ? e.message : e);
} finally {
  await driver.destroy(ref).catch((e) => console.error(`cleanup: ${e instanceof Error ? e.message : e}`));
  if (process.env.SADBOX_DATA?.includes("sadbox-fast-it-")) rmSync(process.env.SADBOX_DATA, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall fast-path checks passed");
