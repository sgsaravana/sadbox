// Cache for the detail view's guest probe (docs/PERFORMANCE-IMPROVEMENT-PLAN.md
// Q-01). One probe per project is cached for config.probeTtlMs (30 s) and
// refreshed behind the request: the page paints the last readings and asks
// again on its next tick. A probe that is slow or fails no longer makes the
// whole detail request wait, and a busy VM is no longer probed four times a
// second. Callers invalidate it after anything that changes what it reports
// (commit, branch switch, sync, push, app install, start/stop, rebuild).
import { config } from "../config";
import { getDriver } from "../driver";

/** Split `key=value` lines (the guest probes print one per line). */
export function kv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

interface Entry {
  guest: Record<string, string>; // last successful readings
  dataAt: number;                // when those were taken (0: never)
  attemptAt: number;             // when a probe last finished (success or not)
  ok: boolean;
  running: Promise<void> | null;
}

const entries = new Map<string, Entry>();

function entryOf(ref: string): Entry {
  let e = entries.get(ref);
  if (!e) entries.set(ref, e = { guest: {}, dataAt: 0, attemptAt: 0, ok: false, running: null });
  return e;
}

/** The next read goes to the VM (after a commit, a branch switch, …). */
export function invalidateGuestProbe(ref: string): void {
  const e = entries.get(ref);
  if (e) e.attemptAt = 0;
}

/** Forget the VM entirely (destroyed, rebuilt, or a new VM under its name). */
export function forgetGuestProbe(ref: string): void {
  entries.delete(ref);
}

/** The cached readings without starting a probe (the resource poll can reuse
 *  the detail probe's disk numbers instead of running `df` again). */
export function peekGuestProbe(ref: string): Record<string, string> {
  return entries.get(ref)?.guest ?? {};
}

/** How old those readings are (null: never taken). */
export function probeAgeMsOf(ref: string): number | null {
  const at = entries.get(ref)?.dataAt ?? 0;
  return at ? Date.now() - at : null;
}

export interface ProbeSnapshot {
  guest: Record<string, string>;
  ageMs: number | null;   // age of the readings shown (null: none yet)
  stale: boolean;         // readings older than the TTL (or none)
  pending: boolean;       // a probe is running
  /** What the most recent completed probe did. False means the last attempt
   *  failed even if older readings are still cached. */
  ok: boolean;
  attempted: boolean;     // a probe has completed at least once
}

/** Start a probe unless one is running or the cache is fresh. */
function start(ref: string, script: string, timeoutMs: number, force: boolean): Promise<void> | null {
  const e = entryOf(ref);
  if (e.running) return e.running;
  const ttl = config.probeTtlMs;
  if (!force && e.attemptAt && Date.now() - e.attemptAt < ttl) return null;
  e.attemptAt = Date.now(); // a failed probe is cached too: no hot retry loop
  e.running = getDriver().exec(ref, ["sh", "-c", script], { timeoutMs })
    .then((r) => {
      const guest = r.exitCode === 0 ? kv(r.stdout) : {};
      if (Object.keys(guest).length) { e.guest = guest; e.dataAt = Date.now(); e.ok = true; }
      else e.ok = false; // keep the last readings, but say the latest probe failed
    })
    .catch(() => { e.ok = false; /* the VM may be busy or gone; the last readings stand */ })
    .finally(() => { e.running = null; });
  return e.running;
}

const briefly = (p: Promise<void>, ms: number) => Promise.race([p, Bun.sleep(ms)]);

/**
 * The cached probe for `ref`, refreshing behind the request when stale.
 * The first look (nothing cached yet) waits up to `firstWaitMs`; after that the
 * caller gets whatever is known, with `stale`/`pending` to say so.
 */
export async function guestProbeSnapshot(
  ref: string,
  script: string,
  opts: { timeoutMs: number; refresh?: boolean; firstWaitMs?: number } = { timeoutMs: 8_000 },
): Promise<ProbeSnapshot> {
  const e = entryOf(ref);
  const running = start(ref, script, opts.timeoutMs, opts.refresh === true);
  // the first look waits briefly for readings; an explicit refresh (the page's
  // Refresh button) waits too, so the caller sees the new attempt's outcome
  if ((!e.dataAt || opts.refresh === true) && running && (opts.firstWaitMs ?? 1_200) > 0) {
    await briefly(running, opts.firstWaitMs ?? 1_200);
  }
  const ageMs = e.dataAt ? Date.now() - e.dataAt : null;
  return {
    guest: e.guest,
    ageMs,
    stale: ageMs == null || ageMs > config.probeTtlMs,
    pending: e.running != null,
    ok: e.ok,
    attempted: e.attemptAt > 0,
  };
}
