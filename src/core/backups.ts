// A rebuild or a destroy takes the VM's disk with it. A project created from a
// folder or a remote can be re-created from that source, but everything done
// inside the VM since — and for an empty project, everything at all — lives
// only on that disk. So both copy the workdir out first: a tar on the host,
// the newest SADBOX_BACKUP_KEEP of them kept per project.
//
// Restoring one is the merge of two trees: `tar -xf <backup>` into the workdir
// (or into a folder, and push it to the VM from the detail view).
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { logEvent } from "../db";
import { getDriver } from "../driver";
import { LONG_TASK_MS } from "../driver/types";

const driver = getDriver();
const TAR = /\.tar$/;

export interface WorkdirBackup {
  /** file name, `2026-12-01T13-04-22.123Z.tar` */
  file: string;
  /** absolute path on this machine */
  path: string;
  bytes: number;
  /** when it was taken (the file's mtime), ISO */
  at: string;
}

export const backupRoot = () => join(config.dataDir, "backups");
/** Where a project's backups are kept: `~/.sadbox/backups/<project>/`. */
export const backupsFor = (name: string) => join(backupRoot(), name);

// ISO, with the colons swapped for dashes: sorts as it reads
const stamp = (d = new Date()) => d.toISOString().replace(/[:]/g, "-");

/** The project's backups, newest first. */
export function listBackups(name: string): WorkdirBackup[] {
  const dir = backupsFor(name);
  let names: string[];
  try { names = readdirSync(dir).filter((f) => TAR.test(f)); } catch { return []; }
  const out: WorkdirBackup[] = [];
  for (const file of names) {
    const path = join(dir, file);
    try {
      const s = statSync(path);
      out.push({ file, path, bytes: s.size, at: s.mtime.toISOString() });
    } catch {}
  }
  return out.sort((a, b) => (a.file < b.file ? 1 : -1)); // the name is an ISO time
}

/** Stream a guest command's stdout into a host file, a chunk at a time, so a
 *  large workdir is never held in the supervisor's memory. */
function streamToFile(ref: string, cmd: string, dest: string): Promise<number> {
  const s = driver.stream(ref, cmd);
  const out = createWriteStream(dest);
  let bytes = 0;
  let pending: Promise<void> = Promise.resolve();
  const closed = new Promise<void>((resolve) => s.onClose(resolve));
  s.onData((chunk) => {
    bytes += chunk.byteLength;
    pending = pending.then(() => new Promise<void>((ok) => out.write(chunk, () => ok())));
  });
  return closed.then(async () => {
    await pending;
    await new Promise<void>((ok, no) => out.end((e?: Error | null) => (e ? no(e) : ok())));
    return bytes;
  });
}

/** Entries in a tar on this machine, or undefined when it cannot be read. */
function tarEntries(file: string): string[] | undefined {
  const r = Bun.spawnSync(["tar", "-tf", file], { stderr: "pipe" });
  if (r.exitCode !== 0) return undefined;
  return r.stdout.toString().split("\n").filter(Boolean);
}

/** Drop all but the newest `config.backupKeep` backups of a project. */
function pruneBackups(name: string): void {
  if (config.backupKeep <= 0) return;
  for (const old of listBackups(name).slice(config.backupKeep)) {
    try { rmSync(old.path, { force: true }); } catch {}
  }
}

export interface BackupOptions {
  projectId: string;
  /** the project's name — the folder its backups live in */
  name: string;
  /** the VM's ref */
  ref: string;
}

/** Copy the VM's workdir to a tar on this machine, keeping the newest few.
 *
 *  `undefined` when there is no VM to read (nothing can be lost), `null` when
 *  the workdir held nothing to save. Throws when the VM is there but cannot be
 *  read — a rebuild or a destroy decides what that means for it. */
export async function backupWorkdir(o: BackupOptions): Promise<WorkdirBackup | null | undefined> {
  const state = (await driver.inspect(o.ref)).state;
  if (state === "unknown") return undefined;
  if (config.backupKeep <= 0) return undefined;
  // a stopped VM can be read: start it, the caller is about to replace it anyway
  if (state !== "running") await driver.start(o.ref);

  const dir = backupsFor(o.name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = `${stamp()}.tar`;
  const path = join(dir, file);
  const bytes = await streamToFile(
    o.ref,
    `cd ${config.guestWorkdir} && tar -cf - .`,
    path,
  ).catch((e) => {
    rmSync(path, { force: true });
    throw e;
  });

  // an empty workdir is one entry ("./"); a tar that cannot be read back is not a backup
  const entries = tarEntries(path);
  if (!entries) {
    rmSync(path, { force: true });
    throw new Error(`the workdir archive could not be read back (${bytes} bytes)`);
  }
  if (entries.every((e) => e === "./" || e === ".")) {
    rmSync(path, { force: true });
    logEvent(o.projectId, "workdir.backup", "nothing in the workdir to keep");
    return null;
  }
  pruneBackups(o.name);
  logEvent(o.projectId, "workdir.backup", `${entries.length} entr${entries.length === 1 ? "y" : "ies"}, ${Math.round(bytes / 1024)} KB → ${path}`);
  return { file, path, bytes, at: new Date().toISOString() };
}
