// Workdir backups: a rebuild and a destroy copy the VM's workdir to this
// machine first. For an empty project — no folder, no remote — that copy is the
// only thing between a rebuild and losing everything.
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { config } from "../config";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { backupWorkdir, backupsFor, listBackups } from "./backups";
import { destroyProject, rebuildProject, refFor } from "./projects";

const WD = process.env.SADBOX_TEST_WORKDIR!;
const clean = () => { for (const e of readdirSync(WD)) rmSync(join(WD, e), { recursive: true, force: true }); };
// history_mounted: these VMs keep their agent history on the host already, so a
// rebuild does not try to rescue it first (the stub has no such store)
const project = (id: string) => {
  makeProject(id);
  db.query("UPDATE projects SET history_mounted = 1 WHERE id = ?").run(id);
  return { id, name: `proj-${id}`, ref: refFor(`proj-${id}`) };
};
const backupOf = (p: { id: string; name: string; ref: string }) =>
  backupWorkdir({ projectId: p.id, name: p.name, ref: p.ref });

/** The files in a backup, as `path → content`. */
function unpack(path: string): Map<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "sadbox-backup-x-"));
  const x = Bun.spawnSync(["tar", "-xf", path, "-C", dir], { stderr: "pipe" });
  if (x.exitCode !== 0) throw new Error(`tar -xf: ${x.stderr.toString()}`);
  const out = new Map<string, string>();
  for (const rel of readdirSync(dir)) {
    const p = join(dir, rel);
    try { out.set(rel, readFileSync(p, "utf8")); } catch { out.set(rel, ""); }
  }
  rmSync(dir, { recursive: true, force: true });
  return out;
}

beforeEach(() => { clean(); });

describe("backupWorkdir", () => {
  test("copies the workdir to a tar on this machine", async () => {
    const p = project("bk-copy");
    writeFileSync(join(WD, "app.ts"), "export const x = 1\n");
    writeFileSync(join(WD, "README.md"), "# hello\n");

    const b = await backupOf(p);
    expect(b).not.toBeNull();
    expect(existsSync(b!.path)).toBe(true);
    expect(b!.bytes).toBeGreaterThan(0);
    const files = unpack(b!.path);
    expect(files.get("app.ts")).toBe("export const x = 1\n");
    expect(files.get("README.md")).toBe("# hello\n");
    expect(listBackups(p.name).map((x) => x.file)).toEqual([b!.file]);
  });

  test("stores nothing when the workdir is empty", async () => {
    const p = project("bk-empty");
    expect(await backupOf(p)).toBeNull();
    expect(listBackups(p.name)).toEqual([]);
  });

  test("keeps only the newest SADBOX_BACKUP_KEEP", async () => {
    const p = project("bk-prune");
    const before = config.backupKeep;
    config.backupKeep = 2;
    try {
      writeFileSync(join(WD, "one.txt"), "1\n");
      const first = await backupOf(p);
      await Bun.sleep(5);
      writeFileSync(join(WD, "two.txt"), "2\n");
      const second = await backupOf(p);
      await Bun.sleep(5);
      writeFileSync(join(WD, "three.txt"), "3\n");
      const third = await backupOf(p);
      const kept = listBackups(p.name);
      expect(kept).toHaveLength(2);
      expect(kept.map((b) => b.file)).toEqual([third!.file, second!.file]);
      expect(existsSync(first!.path)).toBe(false);
      expect(unpack(kept[0].path).get("three.txt")).toBe("3\n");
    } finally { config.backupKeep = before; }
  });
});

describe("what a rebuild or a destroy keeps", () => {
  test("a rebuild of an empty project keeps the workdir before it starts over", async () => {
    const p = project("bk-rebuild");
    db.query("UPDATE projects SET empty = 1 WHERE id = ?").run(p.id);
    writeFileSync(join(WD, "work.txt"), "the only copy\n");

    // the stubbed VM create cannot finish (no volumes in the stub), so the
    // rebuild fails after the destroy; what matters is what was saved first
    await rebuildProject(p.id).catch(() => {});
    const kept = listBackups(p.name);
    expect(kept).toHaveLength(1);
    expect(unpack(kept[0].path).get("work.txt")).toBe("the only copy\n");
  });

  test("a destroy keeps it too", async () => {
    const p = project("bk-destroy");
    writeFileSync(join(WD, "work.txt"), "before the destroy\n");

    await destroyProject(p.id);
    expect(db.query("SELECT state FROM projects WHERE id = ?").get(p.id)).toMatchObject({ state: "destroyed" });
    const kept = listBackups(p.name);
    expect(kept).toHaveLength(1);
    expect(unpack(kept[0].path).get("work.txt")).toBe("before the destroy\n");
  });
});

describe("where they live", () => {
  test("under the data dir, one folder per project", () => {
    expect(backupsFor("sample")).toBe(join(config.dataDir, "backups", "sample"));
  });
});
