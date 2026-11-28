// The proxy caches are off under `bun test` (tests edit the database directly,
// which must be seen at once). These two tests turn them on for a moment to
// prove the TTL and the invalidation path itself.
import { afterEach, describe, expect, test } from "bun:test";
import { cacheSize, cachedValue, invalidateProxyCaches } from "./cache";
import { createRule, deleteRule, evaluate } from "./rules";
import { makeProject } from "../../test/helpers";

const realEnv = process.env.NODE_ENV;
const caching = () => { process.env.NODE_ENV = "production"; };
afterEach(() => {
  process.env.NODE_ENV = realEnv;
  invalidateProxyCaches();
});

describe("proxy caches", () => {
  test("reuse a value for the TTL, and forget it when invalidated", () => {
    caching();
    let builds = 0;
    const build = () => ++builds;
    expect(cachedValue("probe", build, 60_000)).toBe(1);
    expect(cachedValue("probe", build, 60_000)).toBe(1); // hit
    expect(cacheSize()).toBeGreaterThan(0);
    invalidateProxyCaches();
    expect(cachedValue("probe", build, 60_000)).toBe(2); // rebuilt
  });

  test("a block created through the API applies to the next request", () => {
    caching();
    const project = makeProject("cache");
    const req = { host: "blocked.example.com", path: "/", method: "GET" };
    expect(evaluate(project, req).decision).toBe("ask"); // cached as "no rules"
    expect(evaluate(project, req).decision).toBe("ask"); // …from the cache
    const rule = createRule({ scope: "project", projectId: project, action: "block", host: req.host });
    expect(evaluate(project, req).decision).toBe("block");
    deleteRule(rule.id);
    expect(evaluate(project, req).decision).toBe("ask");
  });
});
