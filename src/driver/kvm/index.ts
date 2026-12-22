// The Linux driver (ROADMAP L3): each project is a Cloud Hypervisor microVM on
// KVM, with no network interface, booted from its own clone of an image's disk
// (images.ts), and reached only through sadbox-agent over vsock (../agent.ts).
// Proven in spikes/e-cloud-hypervisor.
//
// A VM is a folder, so it outlives the supervisor:
//
//   ~/.sadbox/kvm/vms/<ref>/vm.json         what it is (image, size, socket, mounts)
//                         /disk.ext4        its disk (a copy of the image's)
//                         /disk.qcow2       …or a qcow2 overlay on it (A-03)
//                         /ch.pid, *.log, console.log
//   ~/.sadbox/run/kvm/<id>/api.sock         CH's REST API — answers while the VM is up
//                         /vsock.sock       the guest's vsock; _1025 gets the agent's "ready"
//
// (sockets apart, under a short name: a unix socket's path must fit in ~104 bytes)
//
// CH runs detached: a supervisor restart leaves VMs running, and finds them
// again by their API sockets. Each VM's host-dials-in socket (the proxy's
// carriers) is served here, a connection at a time, onto the agent's
// `connect` to the guest socket.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runDir } from "../../config";
import { agentClient, awaitAnnouncement, hybridVsock, waitForAgent, type AgentClient } from "../agent";
import type { ProjectDriver, ProjectInfo, ProjectStats, ServiceStatus } from "../types";
import {
  MAX_SOCK_PATH, cloneDisk, overlayDisk, detached, exitedWithin, pidAlive, pidOf as pidOfAt, planMounts, readSpec as readSpecAt,
  socketBridges, tail, waitFor, writeSpec as writeSpecAt, type Share, type VmSpec,
} from "../vm";
import { diskMeta, diskPath, kvmImages } from "./images";
import { CH_VERSION, chBin, kernelPath, kvmDir, virtiofsdBin, vmmProblems } from "./vmm";

export { planMounts };
export type { VmSpec };

const ANNOUNCE_PORT = 1025;
const BOOT_MS = 60_000;
const DEFAULT_CPUS = 2;
const DEFAULT_MEMORY_MB = 2048;
/** Room a project's disk gets beyond the image, when no size is asked for:
 *  sparse, so only what is written takes space. */
const DEFAULT_FREE_GB = 32;
const GiB = 1024 ** 3;

/** Which disk a new VM gets: a full copy of the image's ("raw") or a qcow2
 *  overlay on it. Raw is the default until the overlay is proven on a KVM host
 *  (the qcow2 spike workflow); SADBOX_KVM_OVERLAY=qcow2 turns it on, =raw or =0
 *  forces a copy. A VM keeps the choice it was created with (vm.json). */
function diskKind(): "raw" | "qcow2" {
  return (process.env.SADBOX_KVM_OVERLAY || "").toLowerCase() === "qcow2" ? "qcow2" : "raw";
}

const vmsDir = () => join(kvmDir(), "vms");
const vmDir = (ref: string) => join(vmsDir(), ref);
const file = (ref: string, name: string) => join(vmDir(ref), name);
const sockRoot = () => process.env.SADBOX_KVM_RUN || join(runDir(), "kvm");
const sockDir = (ref: string) => join(sockRoot(), createHash("sha256").update(ref).digest("hex").slice(0, 12));
/** A VM's sockets: CH's API, its vsock (+ _PORT for the guest's dials), virtiofsd's. */
const sock = (ref: string, name: string) => join(sockDir(ref), name);

const readSpec = (ref: string) => readSpecAt(file(ref, "vm.json"));
const writeSpec = (ref: string, spec: VmSpec) => writeSpecAt(file(ref, "vm.json"), spec);
const pidOf = (ref: string) => pidOfAt(file(ref, "ch.pid"));

/** The Cloud Hypervisor processes that still carry this VM's command line. The
 *  pid file alone is not enough: a failed or interrupted boot can leave an
 *  older VMM holding the disk while a new one is started. Exported for tests. */
export async function vmmPids(ref: string): Promise<number[]> {
  const marker = `sadbox.hostname=${ref}`;
  // Linux (including the container image, which has no procps): read /proc
  // directly instead of depending on a `ps` binary.
  if (existsSync("/proc/self/cmdline")) {
    const out: number[] = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (!pid || pid === process.pid) continue;
      let raw = "";
      try { raw = readFileSync(`/proc/${name}/cmdline`, "utf8"); } catch { continue; }
      if (!raw) continue;
      const args = raw.split("\0").filter(Boolean);
      // only the VMM (its argv carries CH's options), never a shell running grep
      if (!args.includes("--api-socket") || !args.includes("--kernel")) continue;
      const cmdline = args.find((a) => a.includes(marker));
      if (!cmdline) continue;
      const after = cmdline.charAt(cmdline.indexOf(marker) + marker.length);
      if (after && after !== " ") continue; // not a prefix of a longer ref
      out.push(pid);
    }
    return out;
  }
  // Other hosts (the KVM driver's unit tests on macOS): ask ps, if it exists.
  const proc = Bun.spawn(["ps", "-axww", "-o", "pid=,command="], { stdout: "pipe", stderr: "ignore" });
  const text = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) return [];
  const out: number[] = [];
  for (const line of text.split("\n")) {
    const m = line.trimStart().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const at = m[2].indexOf(marker);
    if (at < 0) continue;
    const after = m[2].charAt(at + marker.length);
    if (after && after !== " ") continue; // not a prefix of a longer ref
    if (!m[2].includes("--api-socket") || !m[2].includes("--kernel")) continue;
    const pid = Number(m[1]);
    if (pid && pid !== process.pid) out.push(pid);
  }
  return out;
}

/** No VM may boot while an older VMM still holds its disk. */
async function clearStaleVmm(ref: string): Promise<void> {
  for (const pid of await vmmPids(ref)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
    if (await exitedWithin(pid, 5_000)) continue;
    try { process.kill(pid, "SIGKILL"); } catch {}
    if (await exitedWithin(pid, 3_000)) continue;
    throw new Error(`the old Cloud Hypervisor for ${ref} (pid ${pid}) would not stop`);
  }
}

const clients = new Map<string, AgentClient>();
const client = (ref: string) => {
  let c = clients.get(ref);
  if (!c) clients.set(ref, (c = agentClient(hybridVsock(sock(ref, "vsock.sock")))));
  return c;
};

// ---- CH's REST API ----
async function api(ref: string, method: string, path: string, timeoutMs = 2000): Promise<any> {
  const res = await fetch(`http://localhost/api/v1/${path}`, {
    method, unix: sock(ref, "api.sock"), signal: AbortSignal.timeout(timeoutMs),
  } as RequestInit);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

/** Up: its VMM answers, and says the VM is running. */
async function isRunning(ref: string): Promise<boolean> {
  if (!existsSync(sock(ref, "api.sock"))) return false;
  try { return (await api(ref, "GET", "vm.info", 1500))?.state === "Running"; } catch { return false; }
}

async function settledOff(ref: string, withinMs: number): Promise<boolean> {
  for (const until = Date.now() + withinMs; ;) {
    if (!pidAlive(pidOf(ref)) && !(await isRunning(ref))) return true;
    if (Date.now() >= until) return false;
    await Bun.sleep(100);
  }
}

// ---- shared folders (virtiofs) ----
let translateIds: boolean | null = null;
/** virtiofsd ≥ 1.11 can map ids, so the guest user owns what the host user owns. */
function canTranslateIds(bin: string): boolean {
  if (translateIds == null) {
    const r = Bun.spawnSync([bin, "--help"], { stdout: "pipe", stderr: "pipe" });
    translateIds = `${r.stdout}${r.stderr}`.includes("translate-uid");
  }
  return translateIds;
}

function startVirtiofsd(ref: string, spec: VmSpec, s: Share): { path: string; pid: number } {
  const bin = virtiofsdBin();
  if (!bin) throw new Error("this VM shares folders, but virtiofsd is not installed");
  const path = sock(ref, `${s.tag}.sock`);
  rmSync(path, { force: true });
  const args = [`--socket-path=${path}`, `--shared-dir=${s.dir}`, "--sandbox=none", "--cache=auto"];
  const uid = process.getuid?.() ?? 0, gid = process.getgid?.() ?? 0;
  if (canTranslateIds(bin)) args.push(`--translate-uid=map:${spec.uid}:${uid}:1`, `--translate-gid=map:${spec.gid}:${gid}:1`);
  const pid = detached(bin, args, file(ref, `${s.tag}.log`));
  return { path, pid };
}

/** A failed boot must not leave the virtiofsd helpers running against the
 *  folder (they would outlive the VM and pile up on every retry). */
function killVirtiofsd(fss: { pid: number }[]): void {
  for (const f of fss) { try { process.kill(f.pid, "SIGKILL"); } catch {} }
}

// ---- boot ----
export function chArgs(ref: string, spec: VmSpec, fsSockets: { tag: string; sock: string }[]): string[] {
  const args = [
    "--api-socket", `path=${sock(ref, "api.sock")}`,
    "--kernel", kernelPath(),
    "--cmdline", `console=hvc0 root=/dev/vda rw init=/sbin/sadbox-agent sadbox.hostname=${ref} sadbox.announce=${ANNOUNCE_PORT} quiet`,
    "--disk", spec.disk === "qcow2"
      ? `path=${file(ref, "disk.qcow2")},image_type=qcow2`
      : `path=${file(ref, "disk.ext4")},image_type=raw`,
    "--cpus", `boot=${spec.cpus}`,
    // shared memory: virtiofsd reads the guest's buffers directly
    "--memory", `size=${spec.memoryMB}M${fsSockets.length ? ",shared=on" : ""}`,
    "--vsock", `cid=3,socket=${sock(ref, "vsock.sock")}`,
    "--console", `file=${file(ref, "console.log")}`,
    "--serial", "off",
  ];
  for (const f of fsSockets) args.push("--fs", `tag=${f.tag},socket=${f.sock}`);
  return args; // and no --net: the VM has no network interface at all
}

function consoleTail(ref: string, lines = 15): string {
  try { return readFileSync(file(ref, "console.log"), "utf8").trimEnd().split("\n").slice(-lines).join("\n"); } catch { return ""; }
}

async function boot(ref: string): Promise<void> {
  const spec = readSpec(ref);
  if (!spec) throw new Error(`no VM ${ref}`);
  const problems = vmmProblems();
  if (problems.length) throw new Error(problems.map((p) => p.fix ? `${p.error} — ${p.fix}` : p.error).join("; "));
  // never a second VMM on the same disk
  await clearStaleVmm(ref);
  rmSync(sockDir(ref), { recursive: true, force: true });
  mkdirSync(sockDir(ref), { recursive: true, mode: 0o700 });

  const plan = planMounts(spec.mounts.filter((m) => existsSync(m.host)));
  const fsStarted = plan.shares.map((s) => ({ tag: s.tag, ...startVirtiofsd(ref, spec, s) }));
  const fsSockets = fsStarted.map((f) => ({ tag: f.tag, sock: f.path }));
  try {
    for (const f of fsSockets) {
      if (!(await waitFor(f.sock, 5_000))) throw new Error(`virtiofsd did not start for ${f.tag} (see ${file(ref, `${f.tag}.log`)})`);
    }
  } catch (e) {
    killVirtiofsd(fsStarted);
    throw e;
  }

  const announced = awaitAnnouncement(sock(ref, `vsock.sock_${ANNOUNCE_PORT}`));
  rmSync(file(ref, "console.log"), { force: true });
  const pid = detached(chBin(), chArgs(ref, spec, fsSockets), file(ref, "ch.log"));
  writeFileSync(file(ref, "ch.pid"), `${pid}\n`);
  let done = false;
  let timer: Timer | undefined;
  try {
    // the agent says when it is up; polling is the fallback should it not
    const polled = waitForAgent(hybridVsock(sock(ref, "vsock.sock"), 1024, 1000), {
      timeoutMs: BOOT_MS, attemptMs: 1000, gone: () => done || !pidAlive(pid),
    });
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the VM did not come up within ${BOOT_MS / 1000} s`)), BOOT_MS);
    });
    await Promise.race([announced.ready, polled, limit]);
    polled.catch(() => {}); // it gives up once `done` is set
  } catch (e) {
    done = true;
    try { process.kill(pid, "SIGKILL"); } catch {}
    killVirtiofsd(fsStarted);
    const console = consoleTail(ref);
    const log = tail(file(ref, "ch.log"));
    throw new Error(`${(e as Error).message}${log ? `\n${log}` : ""}${console ? `\n--- console\n${console}` : ""}`);
  } finally {
    done = true;
    clearTimeout(timer);
    announced.close();
  }
  // independent shares: replay them together, not one round trip after another
  await Promise.all(plan.mounts.map((m) => client(ref).mount({ tag: m.tag, sub: m.sub, guestPath: m.guest, file: m.file })));
}

// ---- the host-dials-in socket ----
const bridges = socketBridges((ref) => client(ref));

function openBridge(ref: string, socket: { host: string; guest: string }) {
  bridges.open(ref, socket);
}

function closeBridge(ref: string) {
  const spec = readSpec(ref);
  bridges.close(ref, spec?.socket);
}

let restored = false;
/** After a supervisor restart: serve the sockets of the VMs already there. */
function restore() {
  if (restored) return;
  restored = true;
  let refs: string[] = [];
  try { refs = readdirSync(vmsDir()); } catch {}
  bridges.restore(refs.map(readSpec).filter((s): s is VmSpec => !!s));
}

/** Shared folders work when virtiofsd is there and the guest user can write
 *  what it shares: virtiofsd maps ids, or this user already has the image
 *  user's (1000 in sadbox's image). Unprivileged, it can create files only as
 *  this user. */
function canShare(): boolean {
  const bin = virtiofsdBin();
  return !!bin && (process.getuid?.() === 1000 || canTranslateIds(bin));
}

export const kvmDriver: ProjectDriver = {
  name: "kvm",
  capabilities: { snapshot: false, sharedMount: process.platform === "linux" && canShare(), routableIp: false },
  images: kvmImages,

  async serviceStatus(): Promise<ServiceStatus> {
    restore();
    const problems = vmmProblems();
    if (problems.length) return { running: false, error: problems[0].error, fix: problems[0].fix };
    const all = await this.list();
    return {
      running: true, version: `Cloud Hypervisor ${CH_VERSION}`,
      containersRunning: all.filter((v) => v.state === "running").length, containersTotal: all.length,
    };
  },

  async create(ref, image, opts) {
    restore();
    if (readSpec(ref)) throw new Error(`a VM named ${ref} already exists`);
    if (opts?.network && opts.network !== "none") throw new Error(`the KVM driver has no VM networks (asked for "${opts.network}"); VMs reach out only through the proxy`);
    const meta = diskMeta(image);
    if (!meta) throw new Error(`there is no disk for ${image} — run \`sadbox setup\` to build it`);
    const longest = sock(ref, `vsock.sock_${ANNOUNCE_PORT}`);
    if (longest.length > MAX_SOCK_PATH) throw new Error(`the VM's socket paths are too long for a unix socket (${longest}) — set SADBOX_KVM_RUN to a shorter folder`);
    rmSync(vmDir(ref), { recursive: true, force: true });
    mkdirSync(vmDir(ref), { recursive: true, mode: 0o700 });
    const disk = diskKind();
    const spec: VmSpec = {
      ref, image,
      cpus: opts?.cpus ?? DEFAULT_CPUS,
      memoryMB: opts?.memoryMB ?? DEFAULT_MEMORY_MB,
      socket: opts?.socket,
      mounts: opts?.mounts ?? [],
      uid: meta.uid, gid: meta.gid,
      createdAt: new Date().toISOString(),
      disk,
    };
    try {
      const sizeBytes = meta.sizeBytes + (opts?.diskGB ?? DEFAULT_FREE_GB) * GiB;
      if (disk === "qcow2") await overlayDisk(diskPath(image), file(ref, "disk.qcow2"), sizeBytes);
      else await cloneDisk(diskPath(image), file(ref, "disk.ext4"), sizeBytes);
      writeSpec(ref, spec);
      if (spec.socket) openBridge(ref, spec.socket);
      await boot(ref);
    } catch (e) {
      closeBridge(ref);
      const pid = pidOf(ref);
      if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
      rmSync(vmDir(ref), { recursive: true, force: true });
      throw e;
    }
  },

  async destroy(ref) {
    restore();
    if (!existsSync(vmDir(ref))) return;
    await this.stop(ref).catch(() => {});
    closeBridge(ref);
    clients.delete(ref);
    rmSync(vmDir(ref), { recursive: true, force: true });
    rmSync(sockDir(ref), { recursive: true, force: true });
  },

  async start(ref) {
    restore();
    if (!readSpec(ref)) throw new Error(`no VM ${ref}`);
    // CH's API can still say Running while its vsock listener is gone or
    // wedged: that VM reads as running but every exec, terminal and editor
    // call fails. Replace the VMM in that case instead of leaving it stuck.
    if (await isRunning(ref)) {
      if (await client(ref).ping(3_000).then(() => true, () => false)) return;
    }
    const spec = readSpec(ref)!;
    if (spec.socket && !bridges.has(ref)) openBridge(ref, spec.socket);
    await boot(ref);
  },

  async stop(ref) {
    restore();
    const pid = pidOf(ref);
    if (!(await isRunning(ref)) && !pidAlive(pid)) return;
    // politely: the agent shuts everything down and syncs the disk
    await client(ref).poweroff(5_000).catch(() => {});
    if (await exitedWithin(pid, 15_000)) return;
    // the guest did not: ask CH, then make it
    await api(ref, "PUT", "vmm.shutdown").catch(() => {});
    if (await exitedWithin(pid, 5_000)) return;
    try { if (pid) process.kill(pid, "SIGKILL"); } catch {}
    if (await exitedWithin(pid, 3_000)) return;
    throw new Error("could not stop the VM (it is not responding)");
  },

  async setMemory(ref, memoryMB) {
    const spec = readSpec(ref);
    if (!spec) throw new Error(`no VM ${ref}`);
    if (await isRunning(ref)) throw new Error("the VM must be stopped to change its memory");
    writeSpec(ref, { ...spec, memoryMB });
  },

  async setCpus(ref, cpus) {
    const spec = readSpec(ref);
    if (!spec) throw new Error(`no VM ${ref}`);
    if (await isRunning(ref)) throw new Error("the VM must be stopped to change its CPUs");
    writeSpec(ref, { ...spec, cpus });
  },

  async inspect(ref): Promise<ProjectInfo> {
    restore();
    const spec = readSpec(ref);
    if (!spec) return { ref, state: "unknown" };
    return {
      ref, state: (await isRunning(ref)) ? "running" : "stopped",
      network: "none", isolated: true,
      cpus: spec.cpus, memoryLimitBytes: spec.memoryMB * 1024 * 1024,
    };
  },

  async list() {
    let refs: string[] = [];
    try { refs = readdirSync(vmsDir()).filter((r) => !r.startsWith(".")); } catch {}
    const out = await Promise.all(refs.map((r) => this.inspect(r)));
    return out.filter((i) => i.state !== "unknown");
  },

  async stats(ref, timeoutMs = 5_000): Promise<ProjectStats | null> {
    if (!(await isRunning(ref))) return null;
    const spec = readSpec(ref)!;
    const [counters, guest] = await Promise.all([
      api(ref, "GET", "vm.counters", timeoutMs).catch(() => null),
      client(ref).exec(["sh", "-c",
        "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; " +
        "awk -F'[: ]+' '/^[ ]*[^:]+:/{rx+=$3; tx+=$11} END{print \"net_rx=\"rx; print \"net_tx=\"tx}' /proc/net/dev; " +
        "echo procs $(ls -d /proc/[0-9]* | wc -l)",
      ], { user: "root", timeoutMs }),
    ]);
    const s: ProjectStats = { memoryLimitBytes: spec.memoryMB * 1024 * 1024 };
    if (guest.exitCode === 0) {
      const kb = (k: string) => Number(guest.stdout.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] ?? NaN) * 1024;
      const used = kb("MemTotal") - kb("MemAvailable");
      if (Number.isFinite(used)) s.memoryUsageBytes = used;
      for (const line of guest.stdout.split("\n")) {
        const net = line.match(/^net_(rx|tx)=(\d+)/);
        if (net) {
          if (net[1] === "rx") s.networkRxBytes = Number(net[2]);
          else s.networkTxBytes = Number(net[2]);
        }
      }
      const procs = Number(guest.stdout.match(/^procs\s+(\d+)/m)?.[1] ?? NaN);
      if (Number.isFinite(procs)) s.numProcesses = procs;
    }
    // block devices' counters, summed ({"_disk0": {"read_bytes": …}, …})
    if (counters) {
      let r = 0, w = 0;
      for (const [, c] of Object.entries<any>(counters)) { r += c?.read_bytes ?? 0; w += c?.write_bytes ?? 0; }
      s.blockReadBytes = r;
      s.blockWriteBytes = w;
    }
    // the VMM's CPU time is the guest's (its vCPU threads) plus a little of its own
    try {
      const f = readFileSync(`/proc/${pidOf(ref)}/stat`, "utf8").split(") ").pop()!.split(" ");
      s.cpuUsageUsec = (Number(f[11]) + Number(f[12])) * 10_000; // clock ticks at 100 Hz
    } catch {}
    return s;
  },

  async ping(ref, timeoutMs = 3_000) {
    try { await client(ref).ping(timeoutMs); return true; } catch { return false; }
  },

  exec(ref, cmd, opts) { return client(ref).exec(cmd, opts); },
  execWithStdin(ref, shellCmd, stdin, opts) { return client(ref).execWithStdin(shellCmd, stdin, opts); },
  stream(ref, shellCmd) { return client(ref).stream(shellCmd); },
  connect(ref, guestPath) { return client(ref).connect(guestPath); },
  execCaptureBytes(ref, shellCmd, opts) { return client(ref).execCaptureBytes(shellCmd, opts); },
  terminal(ref, cmd, size) { return client(ref).terminal(cmd, size); },
};
