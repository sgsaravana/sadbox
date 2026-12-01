// The supervisor's own database, copied at boot and every few hours: a corrupt
// file or a bad migration should not take the projects, vault items and rules
// with it.
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, rmSync } from "fs";
import { config } from "../config";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { backupDatabase, dbBackupDir, listDbBackups } from "./dbbackup";

beforeEach(() => {
  for (const b of listDbBackups()) rmSync(b.path, { force: true });
});

describe("backupDatabase", () => {
  test("writes a consistent copy of the live database", () => {
    makeProject("dbb-one");
    const b = backupDatabase();
    expect(b).not.toBeNull();
    expect(existsSync(b!.path)).toBe(true);
    const copy = new Database(b!.path, { readonly: true });
    try {
      const rows = copy.query("SELECT count(*) AS n FROM projects WHERE name = 'proj-dbb-one'").get() as { n: number };
      expect(rows.n).toBe(1);
    } finally { copy.close(); }
    // the live database is untouched
    expect((db.query("SELECT count(*) AS n FROM projects WHERE name = 'proj-dbb-one'").get() as { n: number }).n).toBe(1);
  });

  test("keeps only the newest SADBOX_DB_BACKUP_KEEP", async () => {
    const before = config.dbBackupKeep;
    config.dbBackupKeep = 2;
    try {
      const first = backupDatabase()!;
      await Bun.sleep(5);
      const second = backupDatabase()!;
      await Bun.sleep(5);
      const third = backupDatabase()!;
      const kept = listDbBackups();
      expect(kept).toHaveLength(2);
      expect(kept.map((b) => b.file)).toEqual([third.file, second.file]);
      expect(existsSync(first.path)).toBe(false);
    } finally { config.dbBackupKeep = before; }
  });

  test("is off when SADBOX_DB_BACKUP_KEEP is 0", () => {
    const before = config.dbBackupKeep;
    config.dbBackupKeep = 0;
    try {
      expect(backupDatabase()).toBeNull();
      expect(listDbBackups()).toEqual([]);
    } finally { config.dbBackupKeep = before; }
  });

  test("the copies live beside the workdir ones", () => {
    expect(dbBackupDir()).toBe(`${config.dataDir}/backups/db`);
  });
});
