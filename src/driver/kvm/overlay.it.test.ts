// A-03 experiment: a project's disk as a qcow2 overlay on the image's raw
// disk, instead of a 2.3 GB copy. Needs the same setup as kvm.it.test.ts
// (SADBOX_KVM_IT=<data dir> with kvm/bin and kvm/images) plus qemu-img
// (qemu-utils). Runs only with SADBOX_KVM_OVERLAY_IT=1 — the qcow2-spike
// workflow sets it, so a normal `bun test` never boots a VM.
//
// What it proves: Cloud Hypervisor's qcow2 support (with a raw backing file)
// boots the image, the guest can write, the writes survive stop/start, the
// filesystem grows to the overlay's virtual size, and the image's disk is left
// untouched. Create times for a copy and an overlay are printed for the record.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../../config";
import { kvmDriver as driver } from "./index";
import { diskMeta, diskPath } from "./images";

const setup = process.env.SADBOX_KVM_IT;
const run = !!setup && process.env.SADBOX_KVM_OVERLAY_IT === "1";
const RAW = "sadbox-qcow2-it-raw";
const OVL = "sadbox-qcow2-it-overlay";
const tmp = mkdtempSync("/tmp/sbqcow-");
const timings: Record<string, number> = {};

const timed = async <T>(name: string, f: () => Promise<T>): Promise<T> => {
  const t = performance.now();
  try { return await f(); } finally { timings[name] = Math.round(performance.now() - t); }
};
const vmFile = (ref: string, name: string) => join(config.dataDir, "kvm", "vms", ref, name);
const specOf = (ref: string) => JSON.parse(readFileSync(vmFile(ref, "vm.json"), "utf8"));

beforeAll(() => {
  if (!run) return;
  mkdirSync(join(config.dataDir, "kvm"), { recursive: true });
  for (const d of ["bin", "images"]) {
    if (!existsSync(join(config.dataDir, "kvm", d))) symlinkSync(join(setup!, "kvm", d), join(config.dataDir, "kvm", d));
  }
  process.env.SADBOX_KVM_RUN = join(tmp, "run");
  mkdirSync(process.env.SADBOX_KVM_RUN, { recursive: true });
});

afterAll(async () => {
  if (run) {
    await driver.destroy(RAW).catch(() => {});
    await driver.destroy(OVL).catch(() => {});
    console.log(`qcow2 timings: ${JSON.stringify(timings)}`);
    if (process.env.SADBOX_KVM_IT_TIMINGS) writeFileSync(process.env.SADBOX_KVM_IT_TIMINGS, JSON.stringify(timings, null, 2));
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(!run)("a project disk as a qcow2 overlay", () => {
  test("the host is ready", async () => {
    expect(await driver.serviceStatus()).toMatchObject({ running: true });
    expect(diskMeta(config.baseImage)).toBeTruthy();
  });

  test("a copy boots (the baseline)", async () => {
    process.env.SADBOX_KVM_OVERLAY = "raw";
    await timed("createRawMs", () => driver.create(RAW, config.baseImage,
      { cpus: 2, memoryMB: 1024, diskGB: 4, network: "none" }));
    expect(await driver.inspect(RAW)).toMatchObject({ state: "running" });
    expect(specOf(RAW).disk).toBe("raw");
    expect(existsSync(vmFile(RAW, "disk.ext4"))).toBe(true);
    timings.rawDiskBytes = statSync(vmFile(RAW, "disk.ext4")).blocks * 512; // allocated, not sparse
    await timed("destroyRawMs", () => driver.destroy(RAW));
  }, 120_000);

  test("an overlay on the image's disk boots, writes, and keeps its writes", async () => {
    const base = diskPath(config.baseImage);
    const before = statSync(base);
    process.env.SADBOX_KVM_OVERLAY = "qcow2";
    await timed("createOverlayMs", () => driver.create(OVL, config.baseImage,
      { cpus: 2, memoryMB: 1024, diskGB: 4, network: "none" }));
    expect(await driver.inspect(OVL)).toMatchObject({ state: "running" });
    expect(specOf(OVL).disk).toBe("qcow2");
    expect(existsSync(vmFile(OVL, "disk.qcow2"))).toBe(true);
    expect(existsSync(vmFile(OVL, "disk.ext4"))).toBe(false);
    timings.overlayFileBytes = statSync(vmFile(OVL, "disk.qcow2")).blocks * 512;

    // the guest sees the image's filesystem, and can write to the overlay
    expect((await driver.exec(OVL, ["sh", "-c", "id -un"])).stdout.trim()).toBe("agent");
    expect((await driver.exec(OVL, ["sh", "-c", "echo from-overlay > ~/marker && sync"])).exitCode).toBe(0);
    const df = await driver.exec(OVL, ["sh", "-c", "df -k / | tail -1"]);
    expect(Number(df.stdout.trim().split(/\s+/)[1]) * 1024).toBeGreaterThan(diskMeta(config.baseImage)!.sizeBytes + 3 * 1024 ** 3);

    // a stop/start reopens the same overlay (vm.json remembers the format)
    await timed("stopMs", () => driver.stop(OVL));
    await timed("startOverlayMs", () => driver.start(OVL));
    expect((await driver.exec(OVL, ["cat", "/home/agent/marker"])).stdout).toBe("from-overlay\n");

    // the image every project boots from is read-only in practice: untouched
    const after = statSync(base);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(timings.overlayFileBytes).toBeLessThan(timings.rawDiskBytes ?? Number.MAX_SAFE_INTEGER);

    await timed("destroyOverlayMs", () => driver.destroy(OVL));
    expect(existsSync(vmFile(OVL, "disk.qcow2"))).toBe(false);
  }, 180_000);
});
