// Connection health: a VM the runtime calls "running" can lose its guest
// connection; the monitor must show that and recover when it answers again.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { db } from "../db";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import { getProject, refFor } from "./projects";
import { checkConnection, connectionStatus, forgetConnection } from "./connectivity";
import { subscribeLive } from "./live";

const driver = getDriver();
const ids: string[] = [];
const add = (id: string) => {
  makeProject(id);
  ids.push(id);
  return { id, ref: refFor(getProject(id)!.name) };
};

afterEach(() => {
  for (const id of ids.splice(0)) {
    const p = getProject(id);
    if (p) forgetConnection(refFor(p.name));
    db.query("DELETE FROM projects WHERE id = ?").run(id);
  }
});

describe("VM connection health", () => {
  test("tracks a failed ping as reconnecting, then disconnected, and recovers on success", async () => {
    const { id, ref } = add("conn-health");
    const ping = spyOn(driver, "ping").mockResolvedValue(false);
    try {
      const first = await checkConnection(id, ref, { timeoutMs: 100 });
      expect(first.state).toBe("reconnecting");
      expect(first.failures).toBe(1);

      const second = await checkConnection(id, ref, { timeoutMs: 100 });
      expect(second.state).toBe("disconnected");
      expect(second.failures).toBe(2);

      ping.mockResolvedValue(true);
      const back = await checkConnection(id, ref, { timeoutMs: 100 });
      expect(back.state).toBe("connected");
      expect(back.failures).toBe(0);
      expect(connectionStatus(id, ref).lastOkAt).not.toBeNull();
    } finally {
      ping.mockRestore();
    }
  });

  test("a stopped VM reads as stopped rather than keeping its last failure", async () => {
    const { id, ref } = add("conn-stopped");
    const ping = spyOn(driver, "ping").mockResolvedValue(false);
    try {
      await checkConnection(id, ref, { timeoutMs: 100 });
      expect(connectionStatus(id, ref, false).state).toBe("stopped");
    } finally {
      ping.mockRestore();
    }
  });

  test("concurrent checks share one ping", async () => {
    const { id, ref } = add("conn-share");
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const ping = spyOn(driver, "ping").mockImplementation(() => promise);
    try {
      const a = checkConnection(id, ref, { timeoutMs: 100 });
      const b = checkConnection(id, ref, { timeoutMs: 100 });
      resolve(true);
      const [ra, rb] = await Promise.all([a, b]);
      expect(ra.state).toBe("connected");
      expect(rb.state).toBe("connected");
      expect(ping).toHaveBeenCalledTimes(1);
    } finally {
      ping.mockRestore();
    }
  });

  test("a sustained outage triggers recovery and settles on the fresh result", async () => {
    const { id, ref } = add("conn-recover");
    const ping = spyOn(driver, "ping").mockResolvedValue(false);
    let recoveries = 0;
    const called = Promise.withResolvers<void>();
    const connected = Promise.withResolvers<void>();
    const unsub = subscribeLive(id, (ev) => {
      if (!ev || typeof ev !== "object" || !("type" in ev) || ev.type !== "connection") return;
      if (!("connection" in ev) || !ev.connection || typeof ev.connection !== "object") return;
      if ("state" in ev.connection && ev.connection.state === "connected") connected.resolve();
    });
    const recover = async () => {
      recoveries++;
      ping.mockResolvedValue(true);
      called.resolve();
    };
    try {
      for (let i = 0; i < 3; i++) {
        await checkConnection(id, ref, { timeoutMs: 100, recover, recoverAfterMs: 0 });
      }
      await called.promise;
      await connected.promise;
      expect(recoveries).toBe(1);
      expect(connectionStatus(id, ref).state).toBe("connected");

      // a second outage inside the cooldown does not restart the VM again
      ping.mockResolvedValue(false);
      for (let i = 0; i < 3; i++) {
        await checkConnection(id, ref, { timeoutMs: 100, recover, recoverAfterMs: 0 });
      }
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(recoveries).toBe(1);
    } finally {
      unsub();
      ping.mockRestore();
    }
  });

  test("forgetConnection drops the state", async () => {
    const { id, ref } = add("conn-forget");
    const ping = spyOn(driver, "ping").mockResolvedValue(true);
    try {
      await checkConnection(id, ref, { timeoutMs: 100 });
      expect(connectionStatus(id, ref).state).toBe("connected");
      forgetConnection(ref);
      expect(connectionStatus(id, ref).state).toBe("unknown");
    } finally {
      ping.mockRestore();
    }
  });
});
