import { afterEach, describe, expect, test } from "bun:test";
import { config } from "../config";
import { makeProject } from "../../test/helpers";
import { setWsGrant, wsGrantActive, wsGrantUntil } from "./wsgrant";

const original = config.wsEgress;
const originalMax = config.wsMaxMin;
afterEach(() => {
  config.wsEgress = original;
  config.wsMaxMin = originalMax;
});

describe("the per-project WebSocket grant", () => {
  test("is refused when the deployment has not enabled the feature", () => {
    config.wsEgress = false;
    const A = makeProject("wsgrant-off");
    expect(() => setWsGrant(A, 15)).toThrow(/SADBOX_WS_EGRESS/);
    expect(wsGrantActive(A)).toBe(false);
    expect(wsGrantUntil(A)).toBeNull();
  });

  test("is absolute, clamped to the cap, and revocable", () => {
    config.wsEgress = true;
    config.wsMaxMin = 60;
    const A = makeProject("wsgrant-on");
    const until = setWsGrant(A, 120)!;
    expect(until).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 60 * 60_000 + 1_000);
    expect(wsGrantActive(A)).toBe(true);
    expect(wsGrantUntil(A)).toBe(until);

    expect(setWsGrant(A, 0)).toBeNull();
    expect(wsGrantActive(A)).toBe(false);
    expect(wsGrantUntil(A)).toBeNull();
  });
});
