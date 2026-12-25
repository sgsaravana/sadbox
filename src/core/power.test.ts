import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { getDriver } from "../driver";
import { listBackups } from "./backups";
import { makeProject } from "../../test/helpers";
import { destroyProject, getProject, projectDetails, rebuildProject, recoverProjectConnection, refFor, restartProject, startProject, stopAllProjects, stopProject } from "./projects";

const driver = getDriver();
const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(50); };

describe("stop / start", () => {
  test("stop shuts the VM down and records it; start brings it back", async () => {
    const id = makeProject("pw1");
    const ref = refFor("proj-pw1");

    expect((await stopProject(id)).state).toBe("stopped");
    expect((await driver.inspect(ref)).state).toBe("stopped");
    expect((await projectDetails(id)).state).toBe("stopped");

    expect((await startProject(id)).state).toBe("running");
    expect((await driver.inspect(ref)).state).toBe("running");
  });

  test("start rewrites net.env, so a supervisor upgrade reaches an older VM", async () => {
    const id = makeProject("pw5", "stopped");
    const netEnv = join(process.env.SADBOX_TEST_GUEST_SADBOX!, "net.env");
    writeFileSync(netEnv, 'export HTTPS_PROXY="http://old.example:1"\n');

    await startProject(id);

    const env = readFileSync(netEnv, "utf8");
    const proxy = /^export HTTPS_PROXY="([^"]+)"/m.exec(env)?.[1];
    expect(proxy).toBeTruthy();
    expect(env).toContain(`export PI_PROXY="${proxy}"`);
    expect(env).not.toContain("old.example");
  });

  test("a VM stopped behind sadbox's back is noticed", async () => {
    const id = makeProject("pw2");
    await driver.stop(refFor("proj-pw2"));
    expect(getProject(id)!.state).toBe("running"); // not yet looked at
    const d = await projectDetails(id);
    expect(d.state).toBe("stopped");
    expect(d.live?.state).toBe("stopped");
    expect(getProject(id)!.state).toBe("stopped");
  });

  test("a VM booted behind sadbox's back gets its start finished", async () => {
    const id = makeProject("pw3", "stopped");
    expect((await projectDetails(id)).state).toBe("starting"); // the stub VM is up
    await until(() => getProject(id)!.state === "running");
    expect(getProject(id)!.state).toBe("running");
  });

  test("states sadbox is in the middle of are left alone", async () => {
    const id = makeProject("pw4", "creating");
    await driver.stop(refFor("proj-pw4"));
    expect((await projectDetails(id)).state).toBe("creating");
    await expect(stopProject(id)).rejects.toThrow(/busy/);
    await expect(startProject(id)).rejects.toThrow(/busy/);
  });

  test("restart stops a running VM and boots it again", async () => {
    const id = makeProject("pw6");
    const ref = refFor("proj-pw6");
    expect((await restartProject(id)).state).toBe("running");
    expect((await driver.inspect(ref)).state).toBe("running");
  });

  test("restart skips the pre-stop workdir copy (the disk is kept)", async () => {
    const id = makeProject("pw8");
    const before = listBackups(id).length;
    expect((await restartProject(id)).state).toBe("running");
    expect(listBackups(id).length).toBe(before);
  });

  test("restart on a stopped VM just starts it", async () => {
    const id = makeProject("pw7", "stopped");
    expect((await restartProject(id)).state).toBe("running");
    expect((await driver.inspect(refFor("proj-pw7"))).state).toBe("running");
  });

  test("connection recovery restarts a container VM only when its ping is still failing", async () => {
    const id = makeProject("pwrec");
    const ping = spyOn(driver, "ping").mockResolvedValue(true);
    try {
      expect(await recoverProjectConnection(id)).toBe(false);
      expect(ping).toHaveBeenCalledTimes(1);
      ping.mockResolvedValueOnce(false).mockResolvedValue(true);
      expect(await recoverProjectConnection(id)).toBe(true);
      expect(getProject(id)!.state).toBe("running");
      expect(await driver.inspect(refFor("proj-pwrec"))).toMatchObject({ state: "running" });
    } finally {
      ping.mockRestore();
    }
  });

  test("starting a project that is gone is refused", async () => {
    await expect(startProject("nope")).rejects.toThrow(/not found/);
  });

  test("lifecycle operations on one project do not overlap", async () => {
    const id = makeProject("pwlock");
    const ref = refFor("proj-pwlock");
    const orig = driver.inspect.bind(driver);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const spy = spyOn(driver, "inspect").mockImplementation(async (r) => {
      if (r === ref) { entered.resolve(); await gate.promise; }
      return orig(r);
    });
    try {
      const first = startProject(id);
      await entered.promise;
      await expect(stopProject(id)).rejects.toThrow(/busy/);
      await expect(rebuildProject(id)).rejects.toThrow(/busy/);
      await expect(destroyProject(id)).rejects.toThrow(/busy/);
      gate.resolve();
      expect((await first).state).toBe("running");
    } finally {
      gate.resolve();
      spy.mockRestore();
    }
  });

  test("stopAllProjects stops what runs and reports what it cannot", async () => {
    const a = makeProject("pw9");
    const b = makeProject("pw10");
    makeProject("pw11", "creating"); // busy: not stopped, reported

    const r = await stopAllProjects({ backup: false, concurrency: 2 });

    expect(r.stopped).toContain("proj-pw9");
    expect(r.stopped).toContain("proj-pw10");
    expect((await driver.inspect(refFor("proj-pw9"))).state).toBe("stopped");
    expect((await driver.inspect(refFor("proj-pw10"))).state).toBe("stopped");
    expect(getProject(a)!.state).toBe("stopped");
    expect(getProject(b)!.state).toBe("stopped");
    expect(r.failed.map((f) => f.name)).toContain("proj-pw11");
  });
});
