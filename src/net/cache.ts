// Short-lived caches for the egress proxy (docs/PERFORMANCE-IMPROVEMENT-PLAN
// Q-09). A run of requests — a page load, `bun install`, a git fetch — used to
// re-read the same rules, vault metadata and DNS answers for every request.
//
//   cachedValue(key, build, ttl)  memoize a value for a couple of seconds
//   invalidateProxyCaches()       forget everything (a rule, binding, item or
//                                 access change calls it)
//
// Only metadata is cached: encrypted secret values, never plaintext. Tests run
// with the cache off (NODE_ENV=test), so a test that edits the DB directly
// never reads a stale row.
import { config } from "../config";
import { perfCount } from "../perf";

const enabled = () => config.proxyCache && process.env.NODE_ENV !== "test";
const store = new Map<string, { v: number; at: number; value: unknown }>();
const MAX_ENTRIES = 1_024;
let version = 0;

export function invalidateProxyCaches(): void {
  version++;
  store.clear();
}

export function cacheVersion(): number {
  return version;
}

export function cachedValue<T>(key: string, build: () => T, ttlMs = 2_000): T {
  if (!enabled()) {
    perfCount("proxy.cache.disabled");
    return build();
  }
  const hit = store.get(key);
  if (hit && hit.v === version && Date.now() - hit.at < ttlMs) {
    perfCount("proxy.cache.hit");
    return hit.value as T;
  }
  perfCount("proxy.cache.miss");
  const value = build();
  store.set(key, { v: version, at: Date.now(), value });
  if (store.size > MAX_ENTRIES) for (const k of [...store.keys()].slice(0, 256)) store.delete(k);
  return value;
}

/** For tests and /api/perf: what the cache currently holds. */
export function cacheSize(): number {
  return store.size;
}
