// The supervisor's own state is one SQLite file: projects, vault items (which
// decrypt with the key beside it in the data dir), network rules, logins, the
// event log. A corrupt file or a bad migration takes all of it, so a consistent
// copy is written now and then — at boot and every SADBOX_DB_BACKUP_HOURS.
//
// `VACUUM INTO` is the copy: it reads the live database (WAL included) and
// writes a compact, consistent one, so no `cp` of a file being written and no
// stop is needed. Restoring is stopping sadbox and putting the file back as
// `<data dir>/sadbox.db` (its -wal/-shm siblings removed).
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { db } from "../db";

export interface DbBackup {
  file: string;
  path: string;
  bytes: number;
  at: string;
}

export const dbBackupDir = () => join(config.dataDir, "backups", "db");

/** ISO with the colons swapped for dashes: sorts as it reads. */
const stamp = (d = new Date()) => d.toISOString().replace(/[:]/g, "-");

/** The copies on this machine, newest first. */
export function listDbBackups(): DbBackup[] {
  let names: string[];
  try { names = readdirSync(dbBackupDir()).filter((f) => f.endsWith(".db")); } catch { return []; }
  const out: DbBackup[] = [];
  for (const file of names) {
    const path = join(dbBackupDir(), file);
    try {
      const s = statSync(path);
      out.push({ file, path, bytes: s.size, at: s.mtime.toISOString() });
    } catch {}
  }
  return out.sort((a, b) => (a.file < b.file ? 1 : -1));
}

/** Write a copy of the database now, and drop all but the newest
 *  SADBOX_DB_BACKUP_KEEP. `null` when they are turned off. */
export function backupDatabase(): DbBackup | null {
  if (config.dbBackupKeep <= 0) return null;
  const dir = dbBackupDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = `${stamp()}.db`;
  const path = join(dir, file);
  // a path with a quote in it is not worth supporting, but do not let it break the SQL
  db.run(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  for (const old of listDbBackups().slice(config.dbBackupKeep)) {
    try { rmSync(old.path, { force: true }); } catch {}
  }
  return listDbBackups().find((b) => b.file === file) ?? null;
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** A copy at boot and every SADBOX_DB_BACKUP_HOURS (0 turns it off). */
export function startDatabaseBackupLoop(): void {
  if (timer || config.dbBackupHours <= 0 || config.dbBackupKeep <= 0) return;
  const every = config.dbBackupHours * 3_600_000;
  const tick = () => {
    try {
      const b = backupDatabase();
      if (b) console.log(`sadbox db backup: ${b.path} (${Math.round(b.bytes / 1024)} KB)`);
    } catch (e) {
      console.error(`⚠ db backup failed: ${e instanceof Error ? e.message : e}`);
    }
    timer = setTimeout(tick, every);
  };
  // a minute in: past the migration and the first requests, before a long day
  timer = setTimeout(tick, 60_000);
}
