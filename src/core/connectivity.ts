// Per-VM connection health: whether the supervisor can actually reach a
// running VM right now, not just whether the runtime says its container is
// "running". A quiet period can drop the guest agent connection (Apple's
// container socket bridge, a laptop sleep, a guest agent that was reaped),
// while the runtime still reports the VM as running.
//
// The health monitor pings every running VM periodically so a lost connection
// is noticed and re-established without stopping/starting the VM. The driver's
// ping is also the recovery hook (the macOS container driver restarts its
// guest agent when the fast path is dead). Failures are retried with backoff
// and published on the detail view's live stream so the UI stops showing stale
// "attached" readings.
import { db } from "../db";
import { getDriver } from "../driver";
import { publishLive } from "./live";
import { forgetStats } from "./vitals";

export type ConnectionState = "connected" | "reconnecting" | "disconnected" | "stopped" | "unknown";

export interface ConnectionSnapshot {
  state: ConnectionState;
  lastOkAt: number | null;
  lastCheckAt: number | null;
  failures: number;
}

interface Entry {
  projectId: string;
  ref: string;
  state: Exclude<ConnectionState, "stopped">;
  lastOkAt: number | null;
  lastCheckAt: number | null;
  failures: number;
  busy: Promise<boolean> | null;
  timer: ReturnType<typeof setTimeout> | null;
  published: ConnectionState;
  downSince: number | null;     // first failure in the current outage
  recovering: boolean;          // a recovery attempt is running
  lastRecoverAt: number;        // cooldown so a broken VM is not restarted in a loop
}

const entries = new Map<string, Entry>(); // keyed by driver ref
const RETRY_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
const CHECK_EVERY_MS = 15_000;
const CHECK_TIMEOUT_MS = 4_000;
/** How long a VM must stay unreachable before a driver-level recovery runs.
 *  The guest agent is retried on every ping; this is for a dead VMM/channel. */
const RECOVER_AFTER_MS = 120_000;
const RECOVER_MIN_FAILURES = 3;
const RECOVER_COOLDOWN_MS = 5 * 60_000;
let monitorTimer: ReturnType<typeof setTimeout> | null = null;

const snapshot = (e: Entry | undefined, state?: ConnectionState): ConnectionSnapshot => ({
  state: state ?? e?.state ?? "unknown",
  lastOkAt: e?.lastOkAt ?? null,
  lastCheckAt: e?.lastCheckAt ?? null,
  failures: e?.failures ?? 0,
});

function entryOf(projectId: string, ref: string): Entry {
  let e = entries.get(ref);
  if (!e) {
    e = {
      projectId, ref, state: "unknown", lastOkAt: null, lastCheckAt: null, failures: 0,
      busy: null, timer: null, published: "unknown", downSince: null, recovering: false, lastRecoverAt: 0,
    };
    entries.set(ref, e);
  } else {
    e.projectId = projectId;
  }
  return e;
}

function publish(e: Entry): void {
  if (e.published === e.state) return;
  e.published = e.state;
  publishLive(e.projectId, { type: "connection", connection: snapshot(e) });
}

/** The current health of a VM. A stopped VM always reads "stopped" here, even
 *  if the last live check failed before it stopped. */
export function connectionStatus(projectId: string, ref: string, running = true): ConnectionSnapshot {
  const e = entries.get(ref);
  if (!running) return snapshot(e, "stopped");
  if (e && e.projectId !== projectId) e.projectId = projectId;
  return snapshot(e);
}

function clearRetry(e: Entry): void {
  if (e.timer) { clearTimeout(e.timer); e.timer = null; }
}

function scheduleRetry(e: Entry): void {
  if (e.timer) return;
  const delay = RETRY_MS[Math.min(Math.max(e.failures - 1, 0), RETRY_MS.length - 1)] ?? RETRY_MS[0]!;
  e.timer = setTimeout(() => {
    e.timer = null;
    const row = db.query<{ state: string }, [string]>("SELECT state FROM projects WHERE id = ?").get(e.projectId);
    if (!row || row.state !== "running") return;
    void checkConnection(e.projectId, e.ref, { timeoutMs: CHECK_TIMEOUT_MS, skipDbCheck: true }).catch(() => {});
  }, delay);
  e.timer.unref?.();
}

/** A request/terminal/probe just succeeded: the VM is reachable. */
export function noteConnectionOk(projectId: string, ref: string): void {
  const e = entryOf(projectId, ref);
  e.lastOkAt = Date.now();
  e.lastCheckAt = Date.now();
  e.failures = 0;
  e.state = "connected";
  e.downSince = null;
  clearRetry(e);
  publish(e);
}

/** Something just failed to reach the VM (a probe, a terminal, stats). */
export function noteConnectionFailure(projectId: string, ref: string): void {
  const e = entryOf(projectId, ref);
  const now = Date.now();
  // Several operations can fail together (probe, stats, terminal); count one
  // check per short window rather than escalating on duplicate reports.
  if (e.lastCheckAt != null && now - e.lastCheckAt < 750 && e.failures > 0) return;
  e.lastCheckAt = now;
  e.failures++;
  e.downSince ??= now;
  e.state = e.failures >= 2 ? "disconnected" : "reconnecting";
  forgetStats(ref); // do not keep showing a stale CPU/memory reading as current
  scheduleRetry(e);
  publish(e);
}

export interface CheckConnectionOpts {
  timeoutMs?: number;
  /** If the last check was less than this ago, return that answer instead. */
  minIntervalMs?: number;
  skipDbCheck?: boolean;
  /** Last-resort repair for a VM that stayed unreachable (see startConnectionMonitor). */
  recover?: (projectId: string) => Promise<unknown>;
  recoverAfterMs?: number;
}

function maybeRecover(e: Entry, opts: CheckConnectionOpts): void {
  if (!opts.recover || e.recovering || e.failures < RECOVER_MIN_FAILURES) return;
  const now = Date.now();
  if (now - (e.downSince ?? now) < (opts.recoverAfterMs ?? RECOVER_AFTER_MS)) return;
  if (e.lastRecoverAt && now - e.lastRecoverAt < RECOVER_COOLDOWN_MS) return;
  e.lastRecoverAt = now;
  e.recovering = true;
  const fn = opts.recover;
  console.warn(`⚠ ${e.ref}: unreachable for ${Math.round((now - (e.downSince ?? now)) / 1000)} s — attempting recovery`);
  void Promise.resolve()
    .then(() => fn(e.projectId))
    .catch((err) => console.warn(`⚠ ${e.ref}: recovery failed: ${err instanceof Error ? err.message : err}`))
    .finally(() => {
      e.recovering = false;
      if (entries.get(e.ref) !== e) return;
      // recovery may have noted success already; one fresh ping settles the state
      void checkConnection(e.projectId, e.ref, { timeoutMs: CHECK_TIMEOUT_MS, skipDbCheck: true }).catch(() => {});
    });
}

/** Ping the VM now. On the container driver, ping also re-establishes a lost
 *  guest agent. Safe to call often: concurrent checks for one VM share a ping. */
export async function checkConnection(
  projectId: string, ref: string, opts: CheckConnectionOpts = {},
): Promise<ConnectionSnapshot> {
  const e = entryOf(projectId, ref);
  if (e.busy) {
    await e.busy.catch(() => false);
    return snapshot(e);
  }
  if (opts.minIntervalMs && e.lastCheckAt != null && Date.now() - e.lastCheckAt < opts.minIntervalMs) {
    return snapshot(e);
  }
  if (!opts.skipDbCheck) {
    const row = db.query<{ state: string }, [string]>("SELECT state FROM projects WHERE id = ?").get(projectId);
    if (!row || row.state !== "running") {
      clearRetry(e);
      return snapshot(e, "stopped");
    }
  }
  e.busy = getDriver().ping(ref, opts.timeoutMs ?? CHECK_TIMEOUT_MS).catch(() => false).then((ok) => {
    e.busy = null;
    // the VM was stopped/destroyed while the ping was in flight: do not
    // resurrect its health entry or send a stale connection event
    if (entries.get(ref) !== e) return ok;
    e.lastCheckAt = Date.now();
    if (ok) {
      e.lastOkAt = e.lastCheckAt;
      e.failures = 0;
      e.downSince = null;
      e.state = "connected";
      clearRetry(e);
      publish(e);
    } else {
      e.failures++;
      e.downSince ??= e.lastCheckAt;
      e.state = e.failures >= 2 ? "disconnected" : "reconnecting";
      forgetStats(ref);
      scheduleRetry(e);
      publish(e);
      maybeRecover(e, opts);
    }
    return ok;
  });
  await e.busy.catch(() => false);
  return snapshot(e);
}

/** Drop what is known about a VM (stopped, destroyed or rebuilt). */
export function forgetConnection(ref: string): void {
  const e = entries.get(ref);
  if (!e) return;
  clearRetry(e);
  entries.delete(ref);
}

/** Keep every running VM's connection warm and recover it when it drops.
 *  Started once by the supervisor. A periodic ping also notices a socket
 *  bridge that goes silent while the runtime still calls the VM running. */
export function startConnectionMonitor(
  projects: () => { id: string; ref: string }[],
  recover?: (projectId: string) => Promise<unknown>,
): void {
  if (monitorTimer) return;
  const tick = async () => {
    monitorTimer = null;
    const list = projects();
    let next = 0;
    const worker = async () => {
      for (;;) {
        const p = list[next++];
        if (!p) return;
        await checkConnection(p.id, p.ref, { timeoutMs: CHECK_TIMEOUT_MS, skipDbCheck: true, recover }).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, list.length) }, worker));
    monitorTimer = setTimeout(tick, CHECK_EVERY_MS);
    monitorTimer.unref?.();
  };
  monitorTimer = setTimeout(tick, 3_000);
  monitorTimer.unref?.();
}
