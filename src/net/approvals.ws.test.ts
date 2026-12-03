import { afterEach, describe, expect, test } from "bun:test";
import { config } from "../config";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { clearProjectApprovals, listPending, requestApproval, resolveApproval } from "./approvals";
import { listRules } from "./rules";
import { setWsGrant, wsGrantUntil } from "./wsgrant";
import { setFlag } from "../core/flags";

const originalMax = config.wsMaxMin;
afterEach(() => {
  setFlag("wsEgress", false);
  config.wsMaxMin = originalMax;
  db.run("DELETE FROM net_rules");
});

describe("WebSocket approvals", () => {
  test("are keyed by protocol, so an HTTP approval cannot answer one", async () => {
    setFlag("wsEgress", true);
    config.wsMaxMin = 60;
    const P = makeProject("ws-appr-keys");
    setWsGrant(P, 30);

    const ws = requestApproval({ projectId: P, host: "rt.example", method: "GET", scheme: "https", path: "/rt", protocol: "ws" });
    const http = requestApproval({ projectId: P, host: "rt.example", method: "GET", scheme: "https", path: "/rt" });
    const pending = listPending(P);
    expect(pending).toHaveLength(2);
    expect(pending.find((p) => p.protocol === "ws")).toBeTruthy();

    // resolve the HTTP one; the WS one is still waiting
    const httpId = pending.find((p) => p.protocol === "http")!.id;
    resolveApproval(httpId, "block", "once");
    expect(await http).toBe("block");
    expect(listPending(P).filter((p) => p.protocol === "ws")).toHaveLength(1);

    const wsId = listPending(P).find((p) => p.protocol === "ws")!.id;
    resolveApproval(wsId, "allow", "60m");
    expect(await ws).toBe("allow");
    clearProjectApprovals(P, "test done", "ws");
  });

  test("a WS allow always creates a rule, and it never outlives the grant", async () => {
    setFlag("wsEgress", true);
    config.wsMaxMin = 60;
    const P = makeProject("ws-appr-rule");
    const until = setWsGrant(P, 30)!;

    const p = requestApproval({ projectId: P, host: "rt.example", method: "GET", scheme: "https", path: "/rt", protocol: "ws" });
    const id = listPending(P).find((x) => x.protocol === "ws")!.id;
    resolveApproval(id, "allow", "60m");
    expect(await p).toBe("allow");

    const rule = listRules(P).find((r) => r.host === "rt.example");
    expect(rule).toMatchObject({ action: "allow", protocol: "ws" });
    expect(Date.parse(rule!.expires_at!)).toBeLessThanOrEqual(until);
    expect(Date.parse(rule!.expires_at!)).toBeGreaterThan(Date.now());
  });

  test("with no grant, allowing is refused rather than making a standing rule", async () => {
    setFlag("wsEgress", true);
    const P = makeProject("ws-appr-nogrant");
    setWsGrant(P, 0);

    const p = requestApproval({ projectId: P, host: "rt.example", method: "GET", scheme: "https", path: "/rt", protocol: "ws" });
    const id = listPending(P).find((x) => x.protocol === "ws")!.id;
    resolveApproval(id, "allow", "5m");
    expect(await p).toBe("block");
    expect(listRules(P).some((r) => r.host === "rt.example")).toBe(false);
    expect(wsGrantUntil(P)).toBeNull();
  });
});
