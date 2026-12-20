// ProjectDriver — the swappable boundary between the supervisor and a
// virtualization backend (docs/research/01, decision #3).
// Implementations: container.ts (Apple container CLI, macOS) and kvm/
// (Cloud Hypervisor on KVM, Linux).

import type net from "node:net";

export interface DriverCapabilities {
  snapshot: boolean;
  sharedMount: boolean;
  routableIp: boolean;
}

export interface ProjectInfo {
  ref: string;             // driver-native id (container name)
  state: "running" | "stopped" | "unknown";
  address?: string;        // guest IP if routable
  gateway?: string;        // the host's address on the guest's network
  network?: string;        // name of the network the guest is attached to
  isolated?: boolean;      // no network interface at all — only the host socket leads out
  cpus?: number;           // configured vCPUs
  memoryLimitBytes?: number;
}

export interface ProjectStats {
  cpuUsageUsec?: number;   // cumulative — sample twice for a percentage
  memoryUsageBytes?: number;
  memoryLimitBytes?: number;
  numProcesses?: number;
  networkRxBytes?: number;
  networkTxBytes?: number;
  blockReadBytes?: number;
  blockWriteBytes?: number;
}

/** The backend's own service — every VM operation goes through it. */
export interface ServiceStatus {
  running: boolean;
  version?: string;
  containersRunning?: number;
  containersTotal?: number;
  /** Why it is not usable, as the backend reported it. */
  error?: string;
  /** The command that brings it back, when there is one. */
  fix?: string;
}

/** Timeout for guest work that legitimately takes minutes (cloning, copying a
 *  repository in, installing packages, bundling history) — still not forever. */
export const LONG_TASK_MS = 15 * 60_000;

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** What can be piped into a guest command: bytes, a Blob, or a stream that is
 *  read as it is produced (a tar archive is no longer held in memory). */
export type ExecInput = Blob | Uint8Array | ReadableStream<Uint8Array>;

/** Why a terminal ended. `error` is set when the guest connection failed
 *  (or the handle was killed), not when the program exited normally. */
export interface TerminalExit {
  code?: number;
  error?: string;
}

export interface TerminalHandle {
  write(data: Uint8Array | string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(cb: (chunk: Uint8Array) => void): void;
  onExit(cb: (info?: TerminalExit) => void): void;
}

export interface ByteStream {
  write(chunk: Uint8Array): void;
  /** No more input (the guest process sees EOF on stdin). */
  end(): void;
  kill(): void;
  onData(cb: (chunk: Uint8Array) => void): void;
  /** The guest process has exited and all of its output was delivered. */
  onClose(cb: () => void): void;
}

/** The images VMs boot from, as this backend keeps them. */
export interface ImageStore {
  /** The recipe an image was built from (its `sadbox.recipe` label): null if
   *  it does not say, undefined if there is no such image. */
  recipe(image: string): Promise<string | null | undefined>;
  /** Build `image` from a Dockerfile in `contextDir`, labelled with `recipe`.
   *  `inherit` shows the build on this terminal; otherwise its tail is in the
   *  error. `args` are extra `--build-arg` values (the tool versions pinned in
   *  Settings). */
  build(contextDir: string, image: string, recipe: string, opts?: { inherit?: boolean; args?: Record<string, string> }): Promise<void>;
  /** Run a shell snippet once against the image, in something thrown away
   *  afterwards (the toolchain probe for the new-project form). */
  probe(image: string, shellCmd: string): Promise<ExecResult>;
}

export interface ProjectDriver {
  readonly name: string;
  readonly capabilities: DriverCapabilities;
  readonly images: ImageStore;

  /** Whether the backend's service is up. Never throws. */
  serviceStatus(): Promise<ServiceStatus>;

  /** `network: "none"` boots the guest with no network interface. `socket`
   *  publishes a unix socket that a process in the guest listens on (`guest`)
   *  as a socket on the host (`host`) — the host dials in; it is the one
   *  channel a network-less guest has. `mounts` shares host folders (or single
   *  files) into the guest, read-write, for the VM's whole life — a guest cannot
   *  add one later. */
  create(ref: string, image: string, opts?: {
    cpus?: number; memoryMB?: number; diskGB?: number; network?: string;
    socket?: { host: string; guest: string };
    mounts?: { host: string; guest: string }[];
  }): Promise<void>;
  destroy(ref: string): Promise<void>;
  /** Boot a stopped VM again; its disk is as it was left. */
  start(ref: string): Promise<void>;
  /** Shut a VM down, keeping its disk. Forces it off if it does not comply. */
  stop(ref: string): Promise<void>;
  /** Change how much memory a stopped VM boots with next time. Its disk is
   *  untouched. Throws if this backend cannot do it for that VM. */
  setMemory(ref: string, memoryMB: number): Promise<void>;
  /** Change how many vCPUs a stopped VM boots with next time. Its disk is
   *  untouched. Throws if this backend cannot do it for that VM. */
  setCpus(ref: string, cpus: number): Promise<void>;
  inspect(ref: string): Promise<ProjectInfo>;
  list(): Promise<ProjectInfo[]>;
  /** Live resource usage, or null if unavailable. */
  stats(ref: string, timeoutMs?: number): Promise<ProjectStats | null>;
  /** Does the guest answer? A tiny request that starts no process where the
   *  backend has an agent (vz, kvm), so a busy VM that misses a shell probe
   *  still answers. Never throws. */
  ping(ref: string, timeoutMs?: number): Promise<boolean>;

  // Guest commands are given up on (exit 124) if the VM has not answered within
  // `timeoutMs` — 30 s unless stated; pass more for work that really takes long.
  /** Run a command in the guest, capture output. */
  exec(ref: string, cmd: string[], opts?: { user?: string; timeoutMs?: number }): Promise<ExecResult>;
  /** Run a shell snippet in the guest with a byte stream piped to stdin. */
  execWithStdin(ref: string, shellCmd: string, stdin: ExecInput, opts?: { user?: string; timeoutMs?: number }): Promise<ExecResult>;
  /** Run a shell snippet in the guest with both directions streamed: a raw
   *  byte pipe to a process in the guest (port forwards ride on this). */
  stream(ref: string, shellCmd: string): ByteStream;
  /** Run a shell snippet in the guest and stream stdout back as bytes. */
  execCaptureBytes(ref: string, shellCmd: string, opts?: { timeoutMs?: number }): Promise<{ exitCode: number; stdout: Uint8Array }>;
  /** Interactive PTY attached to a command in the guest (the terminal bridge). */
  terminal(ref: string, cmd: string[], size: { cols: number; rows: number }): TerminalHandle;
  /** A raw byte connection to a unix socket in the guest (the guest relay's
   *  carriers, A-02). It comes back paused so nothing is lost before a data
   *  listener is attached: write the request, then attach and resume(). Null
   *  when this backend has no way to reach one — the container driver without
   *  its guest agent (an image from before A-01, or SADBOX_FAST_EXEC=0) —
   *  and the caller falls back to `stream`. */
  connect?(ref: string, guestPath: string): Promise<net.Socket | null>;
}
