import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db } from "../db";
import { flagsView, getFlag, setFlag, wsEgressEnabled } from "./flags";

const clear = () => {
  delete process.env.SADBOX_WS_EGRESS;
  db.run("DELETE FROM settings WHERE key='flag.wsEgress'");
};
beforeEach(clear);
afterEach(clear);

describe("host capability flags", () => {
  test("on by default, and the setting is the normal switch", () => {
    expect(getFlag("wsEgress")).toMatchObject({
      value: true, source: "default", editable: true, env: "SADBOX_WS_EGRESS",
    });
    expect(wsEgressEnabled()).toBe(true);

    expect(setFlag("wsEgress", false)).toMatchObject({ value: false, source: "setting", editable: true });
    expect(wsEgressEnabled()).toBe(false);
    expect(flagsView().find((f) => f.key === "wsEgress")?.value).toBe(false);

    expect(setFlag("wsEgress", true)).toMatchObject({ value: true, source: "setting", editable: true });
    expect(wsEgressEnabled()).toBe(true);
  });

  test("SADBOX_WS_EGRESS=0 is a hard veto the UI cannot override", () => {
    process.env.SADBOX_WS_EGRESS = "0";
    expect(getFlag("wsEgress")).toMatchObject({ value: false, source: "environment", editable: false });
    expect(() => setFlag("wsEgress", true)).toThrow(/SADBOX_WS_EGRESS/);
  });

  test("SADBOX_WS_EGRESS=1 forces it on for existing deployments", () => {
    process.env.SADBOX_WS_EGRESS = "1";
    expect(getFlag("wsEgress")).toMatchObject({ value: true, source: "environment", editable: false });
    expect(() => setFlag("wsEgress", false)).toThrow(/SADBOX_WS_EGRESS/);
  });

  test("an unknown flag is rejected", () => {
    expect(() => setFlag("nope", true)).toThrow(/unknown feature flag/);
  });
});
