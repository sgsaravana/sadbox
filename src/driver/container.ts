// Apple `container` CLI driver (macOS). Every recipe here was proven in
// spikes/a-terminal and spikes/b-image — see their READMEs for the gotchas.
import { createHash } from "crypto";
import { chmodSync, mkdirSync, rmSync } from "fs";
import { readFile, rename, rm, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { VERSION, config, runDir } from "../config";
import { agentClient, unixSocket, waitForAgent, type AgentClient } from "./agent";
import type { ByteStream, ExecInput, ExecResult, ImageStore, TerminalExit, TerminalHandle, ProjectDriver, ProjectInfo, ProjectStats, ServiceStatus } from "./types";

const BIN = config.containerBin;
const volname = (ref: string) => `${ref}-workdir`;

// ---- the guest agent (A-01) ----
// The base image carries /usr/local/bin/sadbox-agent. It listens on a guest
// unix socket published to the host; the driver talks to it with the same
// client the KVM and vz drivers use. The CLI stays the fallback: old images
// have no agent, and SADBOX_FAST_EXEC=0 forces the CLI.
interface AgentState {
  host: string;
  client: AgentClient;
  ready: boolean;
  starting: Promise<void> | null;
  warned: boolean;
  failedAt: number; // do not retry a broken start on every single operation
  missing: boolean; // the image has no guest agent binary: do not ask again
}
const agentStates = new Map<string, AgentState>();
const agentHostPath = (ref: string) =>
  join(runDir(), `${createHash("sha256").update(ref).digest("hex").slice(0, 16)}.agent.sock`);

function agentState(ref: string): AgentState {
  let a = agentStates.get(ref);
  if (!a) {
    const host = agentHostPath(ref);
    a = { host, client: agentClient(unixSocket(host)), ready: false, starting: null, warned: false, failedAt: 0, missing: false };
    agentStates.set(ref, a);
  }
  return a;
}

/** Forget what is known about a VM's agent (stopped, rebuilt, destroyed). */
function forgetAgent(ref: string, removeSocket = false): void {
  const a = agentStates.get(ref);
  if (removeSocket) { try { rmSync(a?.host ?? agentHostPath(ref), { force: true }); } catch {} }
  agentStates.delete(ref);
}

/** Test seam (src/driver/container.agent.test.ts): put a client in a VM's
 *  agent state without a container VM, or clear it. No effect in production. */
export function __setAgentForTest(ref: string, client: AgentClient | null): void {
  if (process.env.NODE_ENV !== "test") return;
  const a = agentState(ref);
  if (client == null) { agentStates.delete(ref); return; }
  a.client = client;
  a.ready = true;
  a.starting = null;
  a.failedAt = 0;
  a.missing = false;
}

export function __resetAgentsForTest(): void {
  if (process.env.NODE_ENV === "test") agentStates.clear();
}

function agentLost(ref: string): void {
  const a = agentStates.get(ref);
  if (a) a.ready = false;
}

function agentUnreachable(r: ExecResult): boolean {
  return r.exitCode === 255 && /cannot reach the agent|the agent hung up/.test(r.stderr);
}

function warnAgentOff(a: AgentState, ref: string, why: string): void {
  if (a.warned) return;
  a.warned = true;
  console.warn(`⚠ ${ref}: fast exec is off (${why}); using the container CLI`);
}

/** The agent for `ref`, starting it if it is not answering yet. Null means
 *  "use the CLI": disabled, an image without the agent, or a failed start. */
async function ensureAgent(ref: string): Promise<AgentClient | null> {
  if (!config.fastExec) return null;
  const a = agentState(ref);
  if (a.ready) return a.client;
  if (a.starting) { await a.starting; return a.ready ? a.client : null; }
  if (a.missing) return null;
  // a transient failure (VM busy, socket being replaced) is retried soon; a
  // permanent "image has no agent" is remembered in `missing`
  if (a.failedAt && Date.now() - a.failedAt < 5_000) return null;
  a.starting = (async () => {
    try {
      const has = await run(["exec", "-u", "root", ref, "sh", "-c", `test -x ${config.guestAgentBin}`], undefined, 5_000);
      if (has.exitCode === TIMED_OUT) {
        // the VM itself is not answering right now; try again after the backoff
        a.failedAt = Date.now();
        return;
      }
      if (has.exitCode !== 0) {
        a.failedAt = Date.now();
        // `test -x` exits 1 with no message when the binary is absent; any
        // other failure (CLI/runtime trouble) is transient, so retry it later
        if (has.exitCode === 1 && !has.stderr.trim()) {
          a.missing = true;
          warnAgentOff(a, ref, "the image has no guest agent — rebuild it");
        }
        return;
      }
      // maybe it is already running (a supervisor restart, the second call)
      try {
        await waitForAgent(unixSocket(a.host), { timeoutMs: 300, attemptMs: 150 });
        a.ready = true;
        a.failedAt = 0;
        return;
      } catch { /* start it below */ }
      const started = await run(["exec", "-u", "root", ref, "sh", "-c",
        `mkdir -p ${dirname(config.guestAgentSocket)} && ` +
        `setsid ${config.guestAgentBin} -listen unix:${config.guestAgentSocket} -init off ` +
        `>/tmp/sadbox-agent.log 2>&1 < /dev/null &`], undefined, 10_000);
      if (started.exitCode !== 0) {
        a.failedAt = Date.now();
        warnAgentOff(a, ref, `could not start it: ${started.stderr.trim() || `exit ${started.exitCode}`}`);
        return;
      }
      await waitForAgent(unixSocket(a.host), { timeoutMs: 1_500, attemptMs: 250 });
      a.ready = true;
      a.failedAt = 0;
      try { chmodSync(a.host, 0o600); } catch {}
    } catch (e) {
      a.failedAt = Date.now();
      warnAgentOff(a, ref, (e as Error).message);
    } finally {
      a.starting = null;
    }
  })();
  await a.starting;
  return a.ready ? a.client : null;
}

/** Run `fn` on the agent; null means the caller should use the CLI. A thrown
 *  connection error (or a 255 from the agent itself) marks it dead so the next
 *  call starts it again. */
async function viaAgent<T>(ref: string, fn: (c: AgentClient) => Promise<T>): Promise<T | null> {
  const c = await ensureAgent(ref);
  if (!c) return null;
  try {
    const r = await fn(c);
    if (r && typeof r === "object" && "exitCode" in r) {
      const res = r as unknown as ExecResult;
      if (agentUnreachable(res)) {
        agentLost(ref);
        return null;
      }
      // A timed-out agent call may mean a stale connection: mark it for a
      // re-ping/restart on the next operation, but still report the timeout to
      // this caller (falling back to the CLI could replay a side effect).
      if (res.exitCode === TIMED_OUT) agentLost(ref);
    }
    return r;
  } catch {
    agentLost(ref);
    return null;
  }
}

// No call into a VM or the container service waits forever: a stuck VM hangs
// commands rather than failing them, and every hung command is a process (and
// a request) that never goes away. Each call gets one of these unless the
// caller knows better.
/** Status queries and short guest commands. */
const QUICK_MS = 30_000;
/** Booting a VM (may pull the image) and tearing one down. */
const LIFECYCLE_MS = 5 * 60_000;

const TIMED_OUT = 124; // exit code reported for a call that was given up on
const timedOutMsg = (ms: number) => `the VM did not respond within ${Math.round(ms / 1000)} s`;

/** Resolve with `done`, or — if it has not settled within `ms` — kill the
 *  process and resolve with `late`. The pipes are not waited for after the
 *  kill: a child of the command may still hold them open. */
function orTimeout<T>(proc: { kill(signal?: number | NodeJS.Signals): void }, done: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: Timer | undefined;
  const gaveUp = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      proc.kill("SIGKILL");
      done.catch(() => {});
      resolve(late);
    }, ms);
  });
  return Promise.race([done, gaveUp]).finally(() => clearTimeout(timer));
}

// What the CLI says when its service (container-apiserver) is not running: it
// does not come back by itself after a reboot or a `brew upgrade container`.
const SERVICE_DOWN = /XPC connection error|container system start|apiserver is not running/i;
const START_CMD = "container system start";

/** The error for a failed CLI call — naming the real cause when the service is down. */
function failed(what: string, stderr: string): Error {
  const msg = stderr.trim();
  if (SERVICE_DOWN.test(msg)) return new Error(`${what}: the container service is not running — start it with \`${START_CMD}\``);
  return new Error(`${what}: ${msg}`);
}

async function run(args: string[], stdin?: ExecInput, timeoutMs = QUICK_MS): Promise<ExecResult> {
  const proc = Bun.spawn([BIN, ...args], {
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const done = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }));
  return orTimeout(proc, done, timeoutMs, { exitCode: TIMED_OUT, stdout: "", stderr: timedOutMsg(timeoutMs) });
}

/** Last resort for a VM that neither stops nor dies: each VM runs under its
 *  own launchd service, and removing that takes the VM down with it. Verified
 *  on container 1.4.1 with a frozen runtime: the VM then reads as stopped and
 *  starts again normally, disk intact. */
async function unloadRuntime(ref: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid == null) return;
  const label = `com.apple.container.container-runtime-linux.${ref}`;
  for (const domain of [`user/${uid}`, `gui/${uid}`]) {
    const p = Bun.spawn(["launchctl", "bootout", `${domain}/${label}`], { stdout: "ignore", stderr: "ignore" });
    if (await orTimeout(p, p.exited, 10_000, 1) === 0) return;
  }
}

async function settledOff(d: Pick<ProjectDriver, "inspect">, ref: string, withinMs: number): Promise<boolean> {
  for (const until = Date.now() + withinMs; ;) {
    if ((await d.inspect(ref)).state !== "running") return true;
    if (Date.now() >= until) return false;
    await Bun.sleep(400);
  }
}

// inspect/list element shape (verified against container CLI 1.4.1):
// { configuration: { id, resources: { cpus, memoryInBytes } },
//   status: { state, networks: [{ ipv4Address }] } }
function parseInfo(c: any): ProjectInfo | null {
  const ref = c?.configuration?.id;
  if (!ref) return null;
  const res = c?.configuration?.resources;
  // status.networks is live; a stopped VM only has the configured attachment
  const net = c?.status?.networks?.[0];
  const configured = c?.configuration?.networks ?? [];
  return {
    ref,
    state: c?.status?.state === "running" ? "running" : "stopped",
    address: (net?.ipv4Address as string | undefined)?.split("/")[0],
    gateway: net?.ipv4Gateway,
    network: net?.network ?? configured[0]?.network,
    isolated: !net && configured.length === 0,
    cpus: res?.cpus,
    memoryLimitBytes: res?.memoryInBytes,
  };
}

const RECIPE_LABEL = "sadbox.recipe";
const BUILD_MS = 30 * 60_000; // installs packages, Node and the agents over the network

/** Run an image build, its output on this terminal or kept for the error. */
export async function runBuild(cmd: string[], what: string, inherit = false): Promise<void> {
  const out = inherit ? "inherit" : "pipe";
  const proc = Bun.spawn(cmd, { stdout: out, stderr: out });
  const timer = setTimeout(() => proc.kill("SIGKILL"), BUILD_MS);
  const [stdout, stderr, code] = await Promise.all([
    proc.stdout instanceof ReadableStream ? new Response(proc.stdout).text() : "",
    proc.stderr instanceof ReadableStream ? new Response(proc.stderr).text() : "",
    proc.exited,
  ]).finally(() => clearTimeout(timer));
  if (code !== 0) {
    const tail = `${stdout}\n${stderr}`.trim().split("\n").slice(-6).join("\n");
    throw new Error(`${what} failed${tail ? `:\n${tail}` : ""}`);
  }
}

// `container image inspect` is a CLI round trip (~70 ms) and a create asks for
// the label of up to four image names. Remember it for a minute; a build here
// drops the entry, and the TTL picks up a `sadbox setup` in another process.
const recipeCache = new Map<string, { at: number; value: string | null | undefined }>();
const RECIPE_TTL_MS = 60_000;

/** Test seam: forget the cached labels (they outlive a test's rewritten image). */
export function __resetImageCacheForTest(): void {
  if (process.env.NODE_ENV === "test") recipeCache.clear();
}

const images: ImageStore = {
  // `image inspect` (container CLI 1.4.1): [{ variants: [{ config: { config: { Labels } } }] }]
  async recipe(image) {
    const hit = recipeCache.get(image);
    if (hit && Date.now() - hit.at < RECIPE_TTL_MS) return hit.value;
    const proc = Bun.spawn([BIN, "image", "inspect", image], { stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    let value: string | null | undefined;
    if (code !== 0) value = undefined;
    else {
      value = null;
      try {
        for (const v of JSON.parse(out)?.[0]?.variants ?? []) {
          const label = v?.config?.config?.Labels?.[RECIPE_LABEL];
          if (label) { value = label; break; }
        }
      } catch {}
    }
    recipeCache.set(image, { at: Date.now(), value });
    return value;
  },

  async build(contextDir, image, recipe, opts) {
    // not --quiet: on container 1.4.1 a quiet build never finishes
    const args = ["build", "--progress", "plain", "-t", image, "--build-arg", `VERSION=${VERSION}`];
    for (const [key, value] of Object.entries(opts?.args ?? {})) args.push("--build-arg", `${key}=${value}`);
    await runBuild([BIN, ...args, "--label", `${RECIPE_LABEL}=${recipe}`, contextDir],
      "base image build", opts?.inherit);
    recipeCache.delete(image); // the label changed
  },

  async probe(image, shellCmd) {
    return run(["run", "--rm", image, "sh", "-c", shellCmd], undefined, LIFECYCLE_MS);
  },
};

/** The guest's own counters, as one shell command (the KVM/vz drivers use the
 *  same fields). `/proc/stat` jiffies → microseconds for cpuUsageUsec. */
const GUEST_STATS = [
  `awk '/^cpu /{s=0;for(i=2;i<=NF;i++)s+=$i} END{print "cpu="s}' /proc/stat`,
  `echo "clk=$(getconf CLK_TCK 2>/dev/null || echo 100)"`,
  `awk '/^MemTotal:/{print "mem_total="$2} /^MemAvailable:/{print "mem_avail="$2}' /proc/meminfo`,
  `awk '$3=="vda"{print "disk_read="$6; print "disk_write="$10}' /proc/diskstats 2>/dev/null`,
  `awk -F'[: ]+' '/^[ ]*[^:]+:/{rx+=$3; tx+=$11} END{print "net_rx="rx; print "net_tx="tx}' /proc/net/dev`,
  `echo "procs=$(ls -d /proc/[0-9]* 2>/dev/null | wc -l)"`,
  "true",
].join("; ");

function parseGuestStats(out: string): ProjectStats | null {
  const v: Record<string, number> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) { const n = Number(line.slice(i + 1)); if (Number.isFinite(n)) v[line.slice(0, i)] = n; }
  }
  const clk = v.clk || 100;
  const stats: ProjectStats = {
    ...(v.cpu != null ? { cpuUsageUsec: (v.cpu * 1_000_000) / clk } : {}),
    ...(v.mem_total != null && v.mem_avail != null
      ? { memoryUsageBytes: (v.mem_total - v.mem_avail) * 1024 } : {}),
    ...(v.procs != null ? { numProcesses: v.procs } : {}),
    ...(v.disk_read != null ? { blockReadBytes: v.disk_read * 512 } : {}),
    ...(v.disk_write != null ? { blockWriteBytes: v.disk_write * 512 } : {}),
    ...(v.net_rx != null ? { networkRxBytes: v.net_rx } : {}),
    ...(v.net_tx != null ? { networkTxBytes: v.net_tx } : {}),
  };
  return Object.keys(stats).length ? stats : null;
}

export const containerDriver: ProjectDriver = {
  name: "container",
  capabilities: { snapshot: false, sharedMount: true, routableIp: true },
  images,

  // `system status --format json` (container CLI 1.4.1):
  // { status: "running", server: { version }, resources: { containersRunning, containersTotal } }
  async serviceStatus(): Promise<ServiceStatus> {
    let r: ExecResult;
    try {
      r = await run(["system", "status", "--format", "json"], undefined, 10_000);
    } catch {
      return { running: false, error: `the \`${BIN}\` CLI was not found — install Apple's container tool (brew install container)` };
    }
    let j: any = null;
    try { j = JSON.parse(r.stdout); } catch {}
    if (r.exitCode === 0 && j?.status === "running") {
      return {
        running: true,
        version: j.server?.version,
        containersRunning: j.resources?.containersRunning,
        containersTotal: j.resources?.containersTotal,
      };
    }
    if (r.exitCode === TIMED_OUT) return { running: false, error: "the container service did not answer within 10 s", fix: "container system stop && container system start" };
    const said = (r.stderr.trim() || r.stdout.trim()).split("\n")[0];
    return { running: false, error: said || `the container service is ${j?.status ?? "not running"}`, fix: START_CMD };
  },

  async create(ref, image, opts) {
    forgetAgent(ref, true); // a recreate starts a fresh VM
    mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    chmodSync(runDir(), 0o700);
    const res: string[] = [];
    if (opts?.cpus) res.push("--cpus", String(opts.cpus));
    if (opts?.memoryMB) res.push("--memory", `${opts.memoryMB}M`);
    if (opts?.diskGB) {
      // sized volume mounted at the workdir caps the project's disk usage
      // (the rootfs itself is thin-provisioned and can't be capped)
      const vol = volname(ref);
      await run(["volume", "delete", vol]); // clear any stale volume, ignore error
      const v = await run(["volume", "create", "-s", `${opts.diskGB}G`, vol]);
      if (v.exitCode !== 0) throw failed("volume create failed", v.stderr);
      res.push("--mount", `type=volume,source=${vol},target=${config.guestWorkdir}`);
    }
    if (opts?.network) res.push("--network", opts.network);
    if (opts?.socket) {
      // verified on container 1.4.1: the host side survives failed dials, the
      // guest listener restarting, and the VM being stopped and started
      await rm(opts.socket.host, { force: true }); // the runtime creates it
      res.push("--publish-socket", `${opts.socket.host}:${opts.socket.guest}`);
    }
    // the guest agent's own socket (A-01); the runtime creates it, the agent
    // binds when it starts below
    const agentHost = agentHostPath(ref);
    await rm(agentHost, { force: true });
    res.push("--publish-socket", `${agentHost}:${config.guestAgentSocket}`);
    // virtiofs, verified on container 1.4.1 (research/13, Spike F.1): ownership
    // maps to the guest user both ways, a single file can be mounted too, and
    // the mounts come back after a stop / start
    for (const m of opts?.mounts ?? []) {
      if (/[:,]/.test(m.host + m.guest)) throw new Error(`cannot mount a path with ':' or ',' in it: ${m.host}`);
      res.push("--volume", `${m.host}:${m.guest}`);
    }
    const r = await run(["run", "--name", ref, "--detach", ...res, image], undefined, LIFECYCLE_MS);
    if (r.exitCode !== 0) throw failed("container run failed", r.stderr);
    await ensureAgent(ref);
  },

  async destroy(ref) {
    await this.stop(ref).catch(() => {}); // also gets a hung VM out of the way
    forgetAgent(ref, true);
    const r = await run(["rm", "--force", ref], undefined, LIFECYCLE_MS);
    if (r.exitCode !== 0 && !/no such|not found/i.test(r.stderr)) {
      throw failed("container rm failed", r.stderr);
    }
    await run(["volume", "delete", volname(ref)]); // best effort; ignore if none
  },

  async start(ref) {
    const r = await run(["start", ref], undefined, 60_000);
    if (r.exitCode !== 0) throw failed("container start failed", r.stderr);
    const a = agentStates.get(ref);
    if (a) { a.ready = false; a.failedAt = 0; a.missing = false; } // a fresh boot: try the agent again
    await ensureAgent(ref);
  },

  async stop(ref) {
    // A hung VM ignores a polite stop, and its commands (this one included)
    // hang with it — so escalate, each step with its own limit.
    agentLost(ref); // the agent dies with the VM
    const r = await run(["stop", "--time", "5", ref], undefined, 12_000);
    if (r.exitCode === 0 && (await this.inspect(ref)).state !== "running") return;
    await run(["kill", ref], undefined, 5_000);
    if (await settledOff(this, ref, 2_000)) return;
    await unloadRuntime(ref);
    if (await settledOff(this, ref, 8_000)) return;
    if (r.stderr.trim()) throw failed("could not stop the VM", r.stderr);
    throw new Error("could not stop the VM (it is not responding)");
  },

  // The CLI has no way to resize an existing container, and recreating one
  // loses everything outside the workdir volume (agent logins, installed
  // packages). The runtime reads the VM's size from its stored configuration
  // each time it boots, though, so that is edited in place. Verified on
  // container 1.4.1: the guest boots with the new size and the disk as it was.
  // `inspect`/`list` keep reporting the old size until the container service
  // restarts; `stats` and the guest itself report the new one.
  async setMemory(ref, memoryMB) {
    if ((await this.inspect(ref)).state === "running") throw new Error("the VM must be stopped to change its memory");
    const dir = join(config.containerDataDir, "containers", ref);
    const field = /("memoryInBytes"\s*:\s*)\d+/g;
    const edits: { path: string; text: string }[] = [];
    for (const name of ["config.json", "runtime-configuration.json"]) {
      const path = join(dir, name);
      const text = await readFile(path, "utf8").catch(() => null);
      // a textual edit, so nothing else in the file is reformatted
      if (text == null || !text.match(field)) throw new Error(`cannot change this VM's memory in place (${name} is not as expected) — Rebuild applies it instead`);
      edits.push({ path, text: text.replace(field, `$1${memoryMB * 1024 * 1024}`) });
    }
    for (const { path, text } of edits) {
      await writeFile(`${path}.sadbox-tmp`, text);
      await rename(`${path}.sadbox-tmp`, path);
    }
  },

  async setCpus(ref, cpus) {
    if ((await this.inspect(ref)).state === "running") throw new Error("the VM must be stopped to change its CPUs");
    const dir = join(config.containerDataDir, "containers", ref);
    const field = /("cpus"\s*:\s*)\d+/g;
    const edits: { path: string; text: string }[] = [];
    for (const name of ["config.json", "runtime-configuration.json"]) {
      const path = join(dir, name);
      const text = await readFile(path, "utf8").catch(() => null);
      // a textual edit, so nothing else in the file is reformatted
      if (text == null || !text.match(field)) throw new Error(`cannot change this VM's CPUs in place (${name} is not as expected) — Rebuild applies it instead`);
      edits.push({ path, text: text.replace(field, `$1${cpus}`) });
    }
    for (const { path, text } of edits) {
      await writeFile(`${path}.sadbox-tmp`, text);
      await rename(`${path}.sadbox-tmp`, path);
    }
  },

  async inspect(ref) {
    const r = await run(["inspect", ref]);
    if (r.exitCode !== 0) return { ref, state: "unknown" };
    try {
      const j = JSON.parse(r.stdout);
      const c = Array.isArray(j) ? j[0] : j;
      return parseInfo(c) ?? { ref, state: "unknown" as const };
    } catch {
      return { ref, state: "unknown" };
    }
  },

  async list() {
    const r = await run(["list", "--all", "--format", "json"]);
    if (r.exitCode !== 0) return [];
    try {
      const j = JSON.parse(r.stdout) as any[];
      return j
        .map(parseInfo)
        .filter((w): w is ProjectInfo => w !== null && w.ref !== "buildkit");
    } catch {
      return [];
    }
  },

  async stats(ref, timeoutMs): Promise<ProjectStats | null> {
    // The CLI's stats takes 1–2 s. Through the agent the same numbers come from
    // /proc in a few milliseconds (A-01); the CLI remains the fallback.
    const r = await viaAgent(ref, (c) =>
      c.exec(["sh", "-c", GUEST_STATS], { timeoutMs: Math.min(timeoutMs ?? 5_000, 5_000) }));
    if (r && r.exitCode === 0) {
      const s = parseGuestStats(r.stdout);
      if (s) {
        const info = await this.inspect(ref).catch(() => null);
        if (info?.memoryLimitBytes) s.memoryLimitBytes = info.memoryLimitBytes;
        return s;
      }
    }
    const r2 = await run(["stats", "--no-stream", "--format", "json", ref], undefined, timeoutMs);
    if (r2.exitCode !== 0) return null;
    try {
      const j = JSON.parse(r2.stdout);
      const s = Array.isArray(j) ? j[0] : j;
      if (!s) return null;
      return {
        cpuUsageUsec: s.cpuUsageUsec,
        memoryUsageBytes: s.memoryUsageBytes,
        memoryLimitBytes: s.memoryLimitBytes,
        numProcesses: s.numProcesses,
        networkRxBytes: s.networkRxBytes,
        networkTxBytes: s.networkTxBytes,
        blockReadBytes: s.blockReadBytes,
        blockWriteBytes: s.blockWriteBytes,
      };
    } catch {
      return null;
    }
  },

  async ping(ref, timeoutMs = 3_000) {
    const pingAgent = async (c: AgentClient | null): Promise<boolean> => {
      if (!c) return false;
      try { await c.ping(Math.min(timeoutMs, 2_000)); return true; }
      catch { agentLost(ref); return false; }
    };
    if (await pingAgent(await ensureAgent(ref))) return true;
    // no agent (or it just failed): the cheapest shell command that proves the
    // VM answers is `true`
    const cliOk = await run(["exec", ref, "true"], undefined, timeoutMs)
      .then((r) => r.exitCode === 0, () => false);
    if (!cliOk) return false;
    // The VM is up; its guest agent connection was stale or its listener died
    // during an idle period. Re-establish it now so the next terminal/stats/
    // probe call does not keep failing on the dead agent socket.
    if (await pingAgent(await ensureAgent(ref))) return true;
    return true; // CLI answers: the VM itself is reachable even if fast exec is not
  },

  async exec(ref, cmd, opts) {
    const via = await viaAgent(ref, (c) => c.exec(cmd, { user: opts?.user, timeoutMs: opts?.timeoutMs }));
    if (via) return via;
    const user = opts?.user ? ["-u", opts.user] : [];
    return run(["exec", ...user, ref, ...cmd], undefined, opts?.timeoutMs);
  },

  async execWithStdin(ref, shellCmd, stdin, opts) {
    const c = await ensureAgent(ref);
    if (c) {
      try {
        const r = await c.execWithStdin(shellCmd, stdin, { user: opts?.user, timeoutMs: opts?.timeoutMs });
        if (!agentUnreachable(r)) {
          if (r.exitCode === TIMED_OUT) agentLost(ref);
          return r;
        }
        agentLost(ref);
      } catch (e) {
        agentLost(ref);
        // a stream may have been partly consumed; replaying it through the CLI
        // would duplicate input, so fail this one rather than corrupt a copy
        if (stdin instanceof ReadableStream) throw e;
      }
    }
    const user = opts?.user ? ["-u", opts.user] : [];
    return run(["exec", "-i", ...user, ref, "sh", "-c", shellCmd], stdin, opts?.timeoutMs);
  },

  async connect(ref, guestPath) {
    const c = await ensureAgent(ref);
    if (!c) return null;
    // A failed dial means the guest socket is not there (the relay is not
    // started), not that the agent is gone — leave its state alone.
    return c.connect(guestPath);
  },

  stream(ref, shellCmd): ByteStream {
    const a = config.fastExec ? agentStates.get(ref) : undefined;
    if (a?.ready) return a.client.stream(shellCmd);
    let dataCb: (chunk: Uint8Array) => void = () => {};
    let closeCb: () => void = () => {};
    const proc = Bun.spawn([BIN, "exec", "-i", ref, "sh", "-c", shellCmd], {
      stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    (async () => {
      try { for await (const chunk of proc.stdout) dataCb(chunk); } catch {}
      await proc.exited.catch(() => {});
      closeCb();
    })();
    return {
      write(chunk) { try { proc.stdin.write(chunk); proc.stdin.flush(); } catch {} },
      end() { try { proc.stdin.end(); } catch {} },
      kill() { try { proc.kill(); } catch {} },
      onData(cb) { dataCb = cb; },
      onClose(cb) { closeCb = cb; },
    };
  },

  async execCaptureBytes(ref, shellCmd, opts) {
    // A large capture can occasionally lose the published socket mid-stream
    // (Apple's container bridge, not the agent); a second attempt usually goes
    // through, and the CLI is the final fallback. This is a read, so retrying
    // cannot duplicate work.
    const c = await ensureAgent(ref);
    if (c) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await c.execCaptureBytes(shellCmd, { timeoutMs: opts?.timeoutMs });
          if (r.exitCode === TIMED_OUT) agentLost(ref);
          return r;
        } catch { if (attempt === 1) agentLost(ref); }
      }
    }
    const proc = Bun.spawn([BIN, "exec", ref, "sh", "-c", shellCmd], {
      stdout: "pipe",
      stderr: "ignore",
    });
    // via arrayBuffer(): Response.bytes() does not reliably hand back a
    // Uint8Array for multi-megabyte output under Bun 1.3
    const done = Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      proc.exited,
    ]).then(([buf, exitCode]) => ({ exitCode, stdout: new Uint8Array(buf) }));
    return orTimeout(proc, done, opts?.timeoutMs ?? QUICK_MS, { exitCode: TIMED_OUT, stdout: new Uint8Array() });
  },

  terminal(ref, cmd, size) {
    const cliTerminal = (): TerminalHandle => {
      let dataCb: (chunk: Uint8Array) => void = () => {};
      let exitCb: (info?: TerminalExit) => void = () => {};
      let ended: TerminalExit | null = null;
      const proc = Bun.spawn(
        [BIN, "exec", "-it", "--env", "COLORTERM", ref, ...cmd],
        {
          // Pin TERM: Bun.Terminal's `name` does not override an inherited TERM,
          // and the guest has no terminfo for exotic host terminals (spike A).
          env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
          terminal: {
            cols: size.cols,
            rows: size.rows,
            name: "xterm-256color",
            data(_t: unknown, chunk: Uint8Array) { dataCb(chunk); },
            exit() {
              ended = {};
              exitCb(ended);
            },
          },
        },
      );
      proc.exited.then((code) => {
        if (ended) return;
        ended = { code };
        exitCb(ended);
      });
      return {
        write(data) { proc.terminal?.write(data as any); },
        resize(cols, rows) { proc.terminal?.resize(cols, rows); },
        kill() {
          const wasEnded = ended != null;
          ended = { error: "closed" };
          proc.kill();
          proc.terminal?.close(); // else the PTY refs the event loop forever (spike A)
          if (!wasEnded) exitCb(ended);
        },
        onData(cb) { dataCb = cb; },
        onExit(cb) {
          exitCb = cb;
          if (ended) queueMicrotask(() => cb(ended!));
        },
      };
    };

    if (!config.fastExec) return cliTerminal();

    // Keep the web terminal alive across a stale/dropped guest-agent
    // connection. The command is tmux attach/create (-A), so reattaching after
    // a reconnect is safe and puts the same session back on screen.
    let dataCb: (chunk: Uint8Array) => void = () => {};
    let exitCb: (info?: TerminalExit) => void = () => {};
    let current: TerminalHandle | null = null;
    let lastSize = size;
    let pending: (Uint8Array | string)[] = [];
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let killed = false;
    let exited = false;
    let attempt = 0;

    const retryLater = (): boolean => {
      attempt++;
      if (attempt > 4) return false;
      const wait = [100, 300, 800, 1_500][Math.min(attempt - 1, 3)]!;
      retryTimer = setTimeout(() => { retryTimer = null; void open(); }, wait);
      retryTimer.unref?.();
      return true;
    };

    const open = async () => {
      if (killed || exited) return;
      try {
        const client = await ensureAgent(ref);
        if (killed || exited) return;
        const agentBacked = client != null;
        const t = client ? client.terminal(cmd, lastSize) : cliTerminal();
        current = t;
        let gotData = false;
        const startedAt = Date.now();
        const writes = pending;
        pending = [];
        for (const w of writes) t.write(w);
        t.resize(lastSize.cols, lastSize.rows);
        t.onData((chunk) => {
          gotData = true;
          if (!killed && !exited) dataCb(chunk);
        });
        t.onExit((info) => {
          if (current !== t) return;
          current = null;
          if (killed || exited) return;
          const error = info?.error && info.error !== "closed" ? info.error : null;
          const quick = !gotData && Date.now() - startedAt < 1_500;
          if (error || quick) {
            if (agentBacked) agentLost(ref);
            if (retryLater()) return;
          }
          exited = true;
          exitCb(info);
        });
      } catch (e) {
        if (killed || exited) return;
        current = null;
        agentLost(ref);
        if (retryLater()) return;
        exited = true;
        exitCb({ error: e instanceof Error ? e.message : String(e) });
      }
    };

    const handle: TerminalHandle = {
      write(data) {
        if (killed || exited) return;
        if (current) current.write(data); else pending.push(data);
      },
      resize(cols, rows) {
        lastSize = { cols, rows };
        current?.resize(cols, rows);
      },
      kill() {
        if (killed) return;
        killed = true;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        const t = current;
        current = null;
        try { t?.kill(); } catch {}
      },
      onData(cb) { dataCb = cb; },
      onExit(cb) { exitCb = cb; },
    };
    void open();
    return handle;
  },
};
