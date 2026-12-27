import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { diskCloneLine, reflinkProbe } from "./diskclone";

const dir = mkdtempSync(join(tmpdir(), "sadbox-reflink-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("disk clone guidance", () => {
  test("reports reflink and full-copy modes", () => {
    expect(diskCloneLine({ supported: true })).toContain("reflink");
    const slow = diskCloneLine({ supported: false, reason: "Invalid argument" });
    expect(slow).toContain("full copy");
    expect(slow).toContain("Invalid argument");
    expect(slow).toContain("btrfs or xfs");
  });

  test("probe cleans up its temporary files", async () => {
    const work = join(dir, "probe");
    mkdirSync(work);
    writeFileSync(join(work, "keep"), "x");
    const result = await reflinkProbe(work);
    expect(typeof result.supported).toBe("boolean");
    if (!result.supported) expect(result.reason).toBeTruthy();
    expect(readdirSync(work)).toEqual(["keep"]);
  });
});
