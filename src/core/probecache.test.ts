// A failed probe after an earlier success must be visible: the cached readings
// can stay for context, but the snapshot says the latest attempt failed so the
// detail view does not claim the old tmux/git/tool state is current.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { getDriver } from "../driver";
import { forgetGuestProbe, guestProbeSnapshot } from "./probecache";

const driver = getDriver();
const REF = "sadbox-probe-failure-test";

afterEach(() => { forgetGuestProbe(REF); });

describe("guest probe snapshot", () => {
  test("reports the last attempt's failure while keeping the cached readings", async () => {
    const exec = spyOn(driver, "exec").mockResolvedValue({
      exitCode: 0, stdout: "tmux_clients=1\nuptime=42\n", stderr: "",
    });
    try {
      const ok = await guestProbeSnapshot(REF, "echo probe", { timeoutMs: 50 });
      expect(ok).toMatchObject({ ok: true, attempted: true, pending: false });
      expect(ok.guest.tmux_clients).toBe("1");

      exec.mockResolvedValue({ exitCode: 124, stdout: "", stderr: "the VM did not respond" });
      const bad = await guestProbeSnapshot(REF, "echo probe", { timeoutMs: 50, refresh: true });
      expect(bad).toMatchObject({ ok: false, attempted: true, pending: false });
      expect(bad.guest.tmux_clients).toBe("1"); // cached, not presented as fresh
    } finally {
      exec.mockRestore();
    }
  });
});
