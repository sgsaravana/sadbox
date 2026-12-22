// A running VM whose guest probe fails must not keep showing the old probe's
// tmux/attached counts and stats as if they were current.
import { afterAll, expect, spyOn, test } from "bun:test";
import { db } from "../db";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { getProject, projectDetails, refFor } from "./projects";
import { connectionStatus, forgetConnection } from "./connectivity";
import { forgetGuestProbe } from "./probecache";

const ID = "details-conn";
makeProject(ID);
const REF = refFor(getProject(ID)!.name);
const driver = getDriver();
const PROBE_OK = [
  "nproc=4", "disk_total=1000", "disk_used=100",
  "tmux_sessions=1", "tmux_windows=2", "tmux_clients=1", "uptime=100",
  "git_branch=main", "git_root_repo=1", "workdir_bytes=50", "git_dirty=0",
].join("\n") + "\n";

afterAll(() => {
  forgetConnection(REF);
  forgetGuestProbe(REF);
  db.query("DELETE FROM projects WHERE id = ?").run(ID);
});

test("a failed probe clears stale tmux/stats and flags the connection", async () => {
  let mode: "ok" | "fail" = "ok";
  const exec = spyOn(driver, "exec").mockImplementation(async (_ref, cmd) => {
    const script = cmd.join(" ");
    if (!script.includes("tmux_clients=")) return { exitCode: 1, stdout: "", stderr: "" };
    return mode === "ok"
      ? { exitCode: 0, stdout: PROBE_OK, stderr: "" }
      : { exitCode: 124, stdout: "", stderr: "the VM did not respond" };
  });
  const stats = spyOn(driver, "stats").mockResolvedValue({
    memoryUsageBytes: 100, memoryLimitBytes: 1024, cpuUsageUsec: 10,
  });
  const ping = spyOn(driver, "ping").mockResolvedValue(false);
  try {
    const first = await projectDetails(ID, { refresh: true });
    expect(first.unresponsive).toBe(false);
    expect(first.tmux.clients).toBe(1);
    expect(first.connection.state).toBe("connected");

    mode = "fail";
    const lost = await projectDetails(ID, { refresh: true });
    expect(lost.unresponsive).toBe(true);
    expect(lost.tmux.clients).toBeNull();
    expect(lost.resources.memoryUsageBytes).toBeNull();
    expect(lost.connection.state).toBe("reconnecting");
    expect(connectionStatus(ID, REF).state).toBe("reconnecting");

    // the VM answers the probe and ping again: a fresh successful look must
    // clear the down state instead of waiting for the monitor's next tick
    mode = "ok";
    ping.mockResolvedValue(true);
    const back = await projectDetails(ID, { refresh: true });
    expect(back.unresponsive).toBe(false);
    expect(back.connection.state).toBe("connected");
    expect(back.tmux.clients).toBe(1);
  } finally {
    exec.mockRestore();
    stats.mockRestore();
    ping.mockRestore();
  }
});
