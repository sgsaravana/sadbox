// Dev-only counters for the performance work (docs/research/18). Off unless
// SADBOX_PERF=1: then /api/perf reports, per endpoint and per driver operation,
// how often it ran, how long it took (p50/p95/max), and the proxy's cache
// hits/misses. Counters live in memory and reset when the supervisor restarts;
// nothing is written to the database and no request data is kept beyond a
// normalized path.
import { config } from "./config";

interface Dist { n: number; total: number; max: number; samples: number[] }
const MAX_SAMPLES = 512;
const dists = new Map<string, Dist>();
const counters = new Map<string, number>();

/** Are counters being recorded? Call sites check this only when they would do
 *  extra work; perfTime/perfCount already no-op when off. */
export const perfOn = (): boolean => config.perf;

/** Add to a named counter (cache hit, cache miss, decrypt, DNS lookup, …). */
export function perfCount(key: string, n = 1): void {
  if (!config.perf) return;
  counters.set(key, (counters.get(key) ?? 0) + n);
}

/** Record one timed operation. */
export function perfTime(key: string, ms: number): void {
  if (!config.perf) return;
  let d = dists.get(key);
  if (!d) dists.set(key, d = { n: 0, total: 0, max: 0, samples: [] });
  d.n++;
  d.total += ms;
  if (ms > d.max) d.max = ms;
  if (d.samples.length < MAX_SAMPLES) d.samples.push(ms);
  else d.samples[Math.floor(Math.random() * MAX_SAMPLES)] = ms; // reservoir
}

/** Time an awaited or synchronous call under `key` and return its result. */
export function timed<T>(key: string, fn: () => T): T {
  if (!config.perf) return fn();
  const t0 = performance.now();
  try {
    const r = fn();
    if (r && typeof (r as { then?: unknown }).then === "function") {
      return (r as unknown as Promise<unknown>).then(
        (v) => { perfTime(key, performance.now() - t0); return v; },
        (e) => { perfTime(key, performance.now() - t0); throw e; },
      ) as T;
    }
    perfTime(key, performance.now() - t0);
    return r;
  } catch (e) {
    perfTime(key, performance.now() - t0);
    throw e;
  }
}

/** A request path with its ids and numbers folded, so /api/projects/ab12cd34
 *  and /api/projects/99aa88bb share one line. Keeps the query string off. */
export function routeKey(path: string): string {
  return path.split("?")[0]
    .replace(/\/[0-9a-f]{6,}(?=\/|$)/gi, "/:id")
    .replace(/\/\d+(?=\/|$)/g, "/:n");
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i]!;
}

// ---- the supervisor's own CPU (A-05) ----
// Moving the proxy's data plane into a Worker is only worth it if the single
// event loop is hot at the expected peak. This reports the supervisor's CPU
// over the last sample window as a percentage of one core; the plan's trigger
// is ~60 %. With SADBOX_PERF=1, read it while the VMs are at their busiest.
let cpuLast = process.cpuUsage();
let cpuAt = Date.now();
let cpuPercent = 0;
let cpuTimer: ReturnType<typeof setInterval> | null = null;

function sampleCpu(now = Date.now()): void {
  const u = process.cpuUsage();
  const dt = now - cpuAt;
  const usedUs = (u.user - cpuLast.user) + (u.system - cpuLast.system);
  if (dt > 0) cpuPercent = Math.round((usedUs / 1000 / dt) * 1000) / 10;
  cpuLast = u;
  cpuAt = now;
}

export interface PerfRow {
  key: string; count: number; totalMs: number; avgMs: number; p50Ms: number; p95Ms: number; maxMs: number;
}

/** Everything recorded, longest total time first. */
export function perfSnapshot(): {
  enabled: boolean; uptimeSec: number; ops: PerfRow[]; counters: Record<string, number>;
  self: { cpuPercentOfOneCore: number; rssBytes: number };
} {
  if (!cpuTimer && config.perf) {
    cpuTimer = setInterval(() => sampleCpu(), 5_000);
    cpuTimer.unref?.();
  }
  const ops: PerfRow[] = [...dists.entries()].map(([key, d]) => {
    const sorted = [...d.samples].sort((a, b) => a - b);
    return {
      key, count: d.n, totalMs: Math.round(d.total), avgMs: Math.round(d.total / d.n * 10) / 10,
      p50Ms: Math.round(quantile(sorted, 0.5) * 10) / 10, p95Ms: Math.round(quantile(sorted, 0.95) * 10) / 10,
      maxMs: Math.round(d.max),
    };
  }).sort((a, b) => b.totalMs - a.totalMs);
  return {
    enabled: config.perf,
    uptimeSec: Math.round(process.uptime()),
    ops,
    counters: Object.fromEntries([...counters.entries()].sort(([a], [b]) => a.localeCompare(b))),
    self: { cpuPercentOfOneCore: cpuPercent, rssBytes: process.memoryUsage().rss },
  };
}

/** Drop everything recorded so far (e.g. to take a clean before/after). */
export function perfReset(): void {
  dists.clear();
  counters.clear();
}
