// Open a VM-written SQLite history database without letting the VM swap the
// file for a symlink between the safety check and SQLite's own open. The main
// file and any WAL sidecars are read through checked descriptors first; SQLite
// then sees either an in-memory copy or a private temp directory.
import { Database } from "bun:sqlite";
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readPlainFile } from "./safepath";

export interface ReadonlyHistoryDb {
  db: Database;
  close: () => void;
}

function optionalFile(root: string, path: string): Buffer | null | undefined {
  try {
    lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return null;
  }
  return readPlainFile(root, path);
}

export function openReadonlyHistoryDb(root: string, path: string): ReadonlyHistoryDb | null {
  const main = readPlainFile(root, path);
  if (!main) return null;
  const wal = optionalFile(root, `${path}-wal`);
  if (wal === null) return null;
  if (!wal) {
    try {
      const db = Database.deserialize(main);
      return { db, close: () => { try { db.close(); } catch {} } };
    } catch {
      return null;
    }
  }
  const shm = optionalFile(root, `${path}-shm`);
  if (shm === null) return null;

  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), "sadbox-history-db-"));
    const copy = join(dir, "opencode.db");
    writeFileSync(copy, main, { mode: 0o600 });
    writeFileSync(`${copy}-wal`, wal, { mode: 0o600 });
    if (shm) writeFileSync(`${copy}-shm`, shm, { mode: 0o600 });
    const db = new Database(copy, { readonly: true });
    let closed = false;
    const cleanupDir = dir;
    return {
      db,
      close: () => {
        if (closed) return;
        closed = true;
        try { db.close(); } catch {}
        try { rmSync(cleanupDir, { recursive: true, force: true }); } catch {}
      },
    };
  } catch {
    if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch {}
    return null;
  }
}
