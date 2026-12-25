// Workdir backups: a rebuild and a destroy copy the VM's workdir to this
// machine first. For an empty project — no folder, no remote — that copy is the
// only thing between a rebuild and losing everything.
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { config } from "../config";
import { getDriver } from "../driver";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { buildTar } from "../../test/tar";
import { backupWorkdir, backupsFor, deleteCheckpoint, listBackups, listCheckpoints, migrateLegacyBackups, restoreBackup, snapshotPass, updateCheckpoint } from "./backups";
import { destroyProject, rebuildProject, refFor, stopProject } from "./projects";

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
  backupWorkdir({ projectId: p.id, ref: p.ref });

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
    expect(listBackups(p.id).map((x) => x.file)).toEqual([b!.file]);
  });

  test("stores nothing when the workdir is empty", async () => {
    const p = project("bk-empty");
    expect(await backupOf(p)).toBeNull();
    expect(listBackups(p.id)).toEqual([]);
  });

  test("records labels and triggers, and keeps pinned checkpoints beyond retention", async () => {
    const p = project("bk-meta");
    const before = config.backupKeep;
    config.backupKeep = 1;
    try {
      writeFileSync(join(WD, "one.txt"), "1\n");
      const old = await backupWorkdir({ projectId: p.id, ref: p.ref, trigger: "manual", label: "  Before theme  " });
      expect(old).toMatchObject({ trigger: "manual", label: "Before theme", pinned: false });
      updateCheckpoint(p.id, old!.file, { pinned: true });

      await Bun.sleep(5);
      writeFileSync(join(WD, "two.txt"), "2\n");
      const newer = await backupWorkdir({ projectId: p.id, ref: p.ref, trigger: "before-rebuild" });
      expect(newer).toMatchObject({ trigger: "before-rebuild", label: null, pinned: false });
      expect(listCheckpoints(p.id).map((c) => c.file)).toEqual([newer!.file, old!.file]);
      expect(listCheckpoints(p.id).find((c) => c.file === old!.file)?.pinned).toBe(true);
    } finally { config.backupKeep = before; }
  });

  test("renames, pins and deletes a checkpoint", async () => {
    const p = project("bk-edit");
    writeFileSync(join(WD, "doc.txt"), "v1\n");
    const b = await backupOf(p);
    expect(updateCheckpoint(p.id, b!.file, { label: "Good version", pinned: true })).toMatchObject({
      label: "Good version", pinned: true, trigger: "manual",
    });
    deleteCheckpoint(p.id, b!.file);
    expect(existsSync(b!.path)).toBe(false);
    expect(listCheckpoints(p.id)).toEqual([]);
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
      const kept = listBackups(p.id);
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
    const kept = listBackups(p.id);
    expect(kept).toHaveLength(1);
    expect(kept[0].trigger).toBe("before-rebuild");
    expect(unpack(kept[0].path).get("work.txt")).toBe("the only copy\n");
  });

  test("a destroy keeps it too", async () => {
    const p = project("bk-destroy");
    writeFileSync(join(WD, "work.txt"), "before the destroy\n");

    await destroyProject(p.id);
    expect(db.query("SELECT state FROM projects WHERE id = ?").get(p.id)).toMatchObject({ state: "destroyed" });
    const kept = listBackups(p.id);
    expect(kept).toHaveLength(1);
    expect(kept[0].trigger).toBe("before-destroy");
    expect(unpack(kept[0].path).get("work.txt")).toBe("before the destroy\n");
  });
});

describe("where they live", () => {
  test("under the data dir, one folder per project id, apart from database copies", () => {
    expect(backupsFor("sample")).toBe(join(config.dataDir, "backups", "projects", "sample"));
    expect(backupsFor("db")).not.toBe(join(config.dataDir, "backups", "db"));
  });

  test("a pre-id backup folder moves to its live project, but not across a reused name", async () => {
    const p = project("bk-legacy");
    writeFileSync(join(WD, "legacy.txt"), "old\n");
    const b = await backupOf(p);
    const legacy = join(config.dataDir, "backups", p.name);
    rmSync(legacy, { recursive: true, force: true });
    rmSync(backupsFor(p.id), { recursive: true, force: true });
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, b!.file), "x");
    expect(migrateLegacyBackups()).toBeGreaterThan(0);
    expect(listBackups(p.id).map((x) => x.file)).toEqual([b!.file]);

    const old = project("bk-legacy-old");
    const legacyOld = join(config.dataDir, "backups", old.name);
    mkdirSync(legacyOld, { recursive: true });
    writeFileSync(join(legacyOld, "2020-01-01T00-00-00.000Z.tar"), "x");
    utimesSync(join(legacyOld, "2020-01-01T00-00-00.000Z.tar"), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    migrateLegacyBackups();
    expect(listBackups(old.id)).toEqual([]);
  });

  test("a reused project name cannot see the old project's backups", async () => {
    const p = project("bk-id-old");
    writeFileSync(join(WD, "private.txt"), "old project only\n");
    const b = await backupOf(p);
    expect(b).not.toBeNull();
    db.query("UPDATE projects SET state = 'destroyed' WHERE id = ?").run(p.id);

    const p2 = project("bk-id-new");
    db.query("UPDATE projects SET name = ? WHERE id = ?").run(p.name, p2.id);
    expect(listBackups(p2.id)).toEqual([]);
    expect(listBackups(p.id).map((x) => x.file)).toEqual([b!.file]);
  });
});

describe("restoring one", () => {
  test("writes the backup's files back, leaves what it does not hold, and keeps the work it replaced", async () => {
    const p = project("bk-restore");
    writeFileSync(join(WD, "keep.txt"), "v1\n");
    const b = await backupOf(p);
    writeFileSync(join(WD, "keep.txt"), "v2\n");
    writeFileSync(join(WD, "later.txt"), "made after the backup\n");
    await Bun.sleep(5);

    const r = await restoreBackup({ projectId: p.id, ref: p.ref, file: b!.file });
    expect(r.entries).toBeGreaterThan(0);
    expect(readFileSync(join(WD, "keep.txt"), "utf8")).toBe("v1\n");
    expect(readFileSync(join(WD, "later.txt"), "utf8")).toBe("made after the backup\n");
    // the work that was in the VM is a backup of its own, taken before the restore
    const kept = listBackups(p.id);
    expect(kept).toHaveLength(2);
    expect(kept[0].trigger).toBe("before-restore");
    expect(unpack(kept[0].path).get("keep.txt")).toBe("v2\n");
  });

  test("refuses an archive that would write outside the workdir", async () => {
    const p = project("bk-restore-unsafe");
    const dir = backupsFor(p.id);
    mkdirSync(dir, { recursive: true });
    const file = "2026-01-01T00-00-00.000Z.tar";
    writeFileSync(join(dir, file), buildTar([
      { name: "../escape.txt", data: "bad\n" },
    ]));
    try {
      await expect(restoreBackup({ projectId: p.id, ref: p.ref, file }))
        .rejects.toThrow(/unsafe path/);
      expect(existsSync(join(WD, "..", "escape.txt"))).toBe(false);
      expect(listBackups(p.id).map((b) => b.file)).toEqual([file]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("retention keeps the archive the restore is reading", async () => {
    const p = project("bk-restore-pin");
    const before = config.backupKeep;
    config.backupKeep = 2;
    try {
      writeFileSync(join(WD, "keep.txt"), "v1\n");
      const old = await backupOf(p);
      config.backupKeep = 1;
      writeFileSync(join(WD, "keep.txt"), "v2\n");

      const r = await restoreBackup({ projectId: p.id, ref: p.ref, file: old!.file });
      expect(r.entries).toBeGreaterThan(0);
      expect(existsSync(old!.path)).toBe(true);
      expect(readFileSync(join(WD, "keep.txt"), "utf8")).toBe("v1\n");
      expect(listBackups(p.id).map((x) => x.file)).toContain(old!.file);
    } finally { config.backupKeep = before; }
  });

  test("refuses a name that is not a backup", async () => {
    const p = project("bk-restore-bad");
    await expect(restoreBackup({ projectId: p.id, ref: p.ref, file: "../etc/passwd" }))
      .rejects.toThrow(/not a backup file name/);
    await expect(restoreBackup({ projectId: p.id, ref: p.ref, file: "nope.tar" }))
      .rejects.toThrow(/no such backup/);
  });
});

describe("a stop", () => {
  test("keeps the workdir when something is newer than the last copy", async () => {
    const p = project("bk-stop");
    writeFileSync(join(WD, "a.txt"), "1\n");

    await stopProject(p.id); // no copy exists yet: one is taken
    expect(listBackups(p.id)).toHaveLength(1);

    await stopProject(p.id); // nothing changed since it
    expect(listBackups(p.id)).toHaveLength(1);

    // a change nothing journaled — the case the agent journal cannot cover.
    // (the stub says "stopped" until the VM is started again, and a stopped
    // VM's workdir cannot change, so start it before writing)
    await getDriver().start(p.ref);
    writeFileSync(join(WD, "a.txt"), "2\n");
    const future = new Date(Date.now() + 5000);
    utimesSync(join(WD, "a.txt"), future, future);
    await stopProject(p.id);
    const kept = listBackups(p.id);
    expect(kept).toHaveLength(2);
    expect(kept[0].trigger).toBe("stop");
    expect(unpack(kept[0].path).get("a.txt")).toBe("2\n");
  });
});

describe("the periodic pass", () => {
  test("copies a running project whose workdir changed, and only when it changed", async () => {
    const a = project("bk-pass-a");
    writeFileSync(join(WD, "pass.txt"), "a\n");

    expect(await snapshotPass([a])).toBe(1);
    expect(listBackups(a.id)).toHaveLength(1);
    expect(listBackups(a.id)[0].trigger).toBe("periodic");

    // nothing changed since: a second pass writes nothing
    expect(await snapshotPass([a])).toBe(0);
    expect(listBackups(a.id)).toHaveLength(1);

    // a stopped VM is skipped: its workdir cannot have changed
    await getDriver().stop(a.ref);
    expect(await snapshotPass([a])).toBe(0);
  });

  test("one project's copy does not mark another's work as copied", async () => {
    const a = project("bk-mark-a");
    const b = project("bk-mark-b");
    writeFileSync(join(WD, "shared.txt"), "x\n");
    expect(await snapshotPass([a])).toBe(1);
    // each project has its own mark, so b's first pass still copies
    expect(await snapshotPass([b])).toBe(1);
    expect(listBackups(b.id)).toHaveLength(1);
  });
});
