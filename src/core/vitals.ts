// Live readings behind the project detail view. `container stats` takes a
// couple of seconds per call and the toolchain probe starts every agent once,
// so neither is run while the page waits: the view is refreshed every few
// seconds, and each refresh is handed the reading the previous one kicked off.
// Only the first look at a VM has to wait, and then only briefly — whatever is
// not ready by then is reported as pending and filled in by the next refresh.
import { config } from "../config";
import { getDriver } from "../driver";
import type { ProjectInfo, ProjectStats } from "../driver/types";
import { forgetGuestProbe } from "./probecache";
import { mergeToolchains, vmToolchain, type ToolInfo } from "./toolchain";

/** A status query that has not answered by now is stuck, not slow. */
export const QUERY_TIMEOUT_MS = 8_000;
/** How long a request waits for a reading it has no earlier copy of. */
const FIRST_WAIT_MS = 1_000;
/** Stats older than this are not shown as current. */
const STATS_MAX_AGE_MS = 30_000;
const TOOLCHAIN_TTL_MS = 5 * 60_000;
/** `inspect` is cheap but not free (one CLI/D-Bus call per VM); a page's
 *  details and its resource poll share one answer for a couple of seconds. */
const INSPECT_TTL_MS = 2_500;

interface Sample { at: number; stats: ProjectStats }
interface Vitals {
  samples: Sample[];              // newest last, at most two (CPU % needs a pair)
  statsBusy: Promise<void> | null;
  statsGen: number;               // a sample finishing after a connection drop is stale
  tools: ToolInfo[] | null;
  toolsAt: number;
  toolsBusy: Promise<void> | null;
  toolsGen: number;              // a probe finishing after an update is stale
}

const vitals = new Map<string, Vitals>();
const of = (ref: string): Vitals => {
  let v = vitals.get(ref);
  if (!v) vitals.set(ref, v = { samples: [], statsBusy: null, statsGen: 0, tools: null, toolsAt: 0, toolsBusy: null, toolsGen: 0 });
  return v;
};

/** Drop what is known about a VM (it was destroyed or rebuilt). */
export function forgetVitals(ref: string): void {
  vitals.delete(ref);
  inspects.delete(ref);
  forgetGuestProbe(ref);
}

/** A lifecycle change just happened: the next look asks the driver again. */
export function forgetInspect(ref: string): void {
  inspects.delete(ref);
}

interface Inspect { at: number; value: ProjectInfo | null; running: Promise<ProjectInfo> | null }
const inspects = new Map<string, Inspect>();

/** `driver.inspect`, shared for a couple of seconds between the detail page,
 *  its resource poll and the projects list. Never cached across a start/stop/
 *  rebuild: those call forgetInspect. */
export function inspectCached(ref: string): Promise<ProjectInfo> {
  let e = inspects.get(ref);
  if (!e) inspects.set(ref, e = { at: 0, value: null, running: null });
  if (e.running) return e.running;
  if (e.at && Date.now() - e.at < INSPECT_TTL_MS && e.value) return Promise.resolve(e.value);
  const p = getDriver().inspect(ref).then(
    (value) => { e!.value = value; e!.at = Date.now(); return value; },
    (err) => { e!.at = 0; throw err; },
  ).finally(() => { e!.running = null; });
  e.running = p;
  return p;
}

/** Drop cached CPU/memory samples (the VM became unreachable): the graph must
 *  not show the last reading as current after the connection was lost. A
 *  sample already in flight is ignored when it lands. */
export function forgetStats(ref: string): void {
  const v = vitals.get(ref);
  if (!v) return;
  v.samples = [];
  v.statsGen++;
}

/** Forget the cached tool versions after an in-VM update; the next detail
 *  refresh probes the VM again. A probe already in flight is ignored. */
export function forgetToolchain(ref: string): void {
  const v = vitals.get(ref);
  if (!v) return;
  v.tools = null;
  v.toolsAt = 0;
  v.toolsGen++;
}

/** Store freshly probed versions (after an update) without waiting for the
 *  detail view's next probe. */
export function setToolchain(ref: string, tools: ToolInfo[]): void {
  const v = of(ref);
  v.tools = tools;
  v.toolsAt = Date.now();
  v.toolsGen++;
}

const briefly = (p: Promise<void>, ms: number) => Promise.race([p, Bun.sleep(ms)]);

/** Share of the VM's CPUs in use between two samples, 0–100. */
export function cpuPercent(a: Sample, b: Sample, cpus: number): number | null {
  const wallUsec = (b.at - a.at) * 1000;
  if (a.stats.cpuUsageUsec == null || b.stats.cpuUsageUsec == null || !cpus || wallUsec < 200_000) return null;
  const used = b.stats.cpuUsageUsec - a.stats.cpuUsageUsec;
  return Math.max(0, Math.min(100, (used / (wallUsec * cpus)) * 100));
}

export interface LiveStats { stats: ProjectStats | null; cpuPercent: number | null; pending: boolean }

/** Latest resource usage of a running VM. Starts a new sample unless the last
 *  one is younger than config.statsMinMs (the detail page polls every 1.5 s;
 *  one `stats` call takes 1–2 s on the CLI backend), and answers with the most
 *  recent one there is. */
export async function liveStats(ref: string, cpus: number | undefined, firstWaitMs = FIRST_WAIT_MS): Promise<LiveStats> {
  const v = of(ref);
  if (!v.statsBusy && (!v.samples.length || Date.now() - v.samples[v.samples.length - 1]!.at >= config.statsMinMs)) {
    const started = Date.now();
    const gen = v.statsGen;
    v.statsBusy = getDriver().stats(ref, QUERY_TIMEOUT_MS).catch(() => null).then((stats) => {
      v.statsBusy = null;
      // stamped mid-flight: the CLI reads the counters partway through the call
      if (stats && gen === v.statsGen) v.samples = [...v.samples, { at: (started + Date.now()) / 2, stats }].slice(-2);
    });
  }
  const current = () => {
    const s = v.samples[v.samples.length - 1];
    return s && Date.now() - s.at < STATS_MAX_AGE_MS ? s : null;
  };
  if (!current() && v.statsBusy) await briefly(v.statsBusy, firstWaitMs);
  const last = current();
  const prev = v.samples.length === 2 ? v.samples[0]! : null;
  return {
    stats: last?.stats ?? null,
    cpuPercent: last && prev && last.at - prev.at < STATS_MAX_AGE_MS ? cpuPercent(prev, last, cpus ?? 0) : null,
    pending: !last && v.statsBusy != null,
  };
}

/** Agents and tools installed in a running VM. They change rarely, so the
 *  answer is kept for a few minutes and refreshed behind the scenes. */
export async function liveToolchain(ref: string, firstWaitMs = FIRST_WAIT_MS): Promise<{ tools: ToolInfo[] | null; pending: boolean }> {
  const v = of(ref);
  if (!v.toolsBusy && Date.now() - v.toolsAt > TOOLCHAIN_TTL_MS) {
    const gen = v.toolsGen;
    // The first look probes every tool; after that only the four that can
    // change in place (S-04), merged over the ones already known. Starting
    // the agents can be slow on an Intel Mac, so the full probe gets longer
    // than a normal query.
    const timeout = v.tools ? QUERY_TIMEOUT_MS : 30_000;
    v.toolsBusy = vmToolchain(ref, timeout, { all: !v.tools }).catch(() => null).then((tools) => {
      v.toolsBusy = null;
      if (tools && gen === v.toolsGen) {
        v.tools = v.tools ? mergeToolchains(tools, v.tools) : tools;
        v.toolsAt = Date.now();
      }
    });
  }
  if (!v.tools && v.toolsBusy) await briefly(v.toolsBusy, firstWaitMs);
  return { tools: v.tools, pending: !v.tools && v.toolsBusy != null };
}
