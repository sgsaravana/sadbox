import { afterEach, describe, expect, test } from "bun:test";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { clearProjectApprovals, listPending, requestApproval, resolveApproval } from "./approvals";

afterEach(() => { db.run("DELETE FROM net_rules"); });

describe("pending approval view", () => {
  test("carries the requesting tool when the program names itself", async () => {
    const P = makeProject("appr-tool");
    const p = requestApproval({
      projectId: P, host: "api.example", method: "GET", scheme: "https", path: "/v1",
      tool: "curl/8.7.1",
    });
    const [view] = listPending(P);
    expect(view.tool).toBe("curl/8.7.1");
    resolveApproval(view.id, "block", "once");
    expect(await p).toBe("block");
    clearProjectApprovals(P);
  });

  test("omits the tool when the request had no User-Agent", async () => {
    const P = makeProject("appr-notool");
    const p = requestApproval({ projectId: P, host: "api.example", method: "GET", scheme: "https", path: "/" });
    const [view] = listPending(P);
    expect(view.tool).toBeUndefined();
    resolveApproval(view.id, "block", "once");
    expect(await p).toBe("block");
    clearProjectApprovals(P);
  });
});
