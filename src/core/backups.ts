// A rebuild or a destroy takes the VM's disk with it. A project created from a
// folder or a remote can be re-created from that source, but everything done
// inside the VM since — and for an empty project, everything at all — lives
// only on that disk. So both copy the workdir out first: a tar on the host,
// the newest SADBOX_BACKUP_KEEP of them kept per project.
//
// A stop takes one too, when anything in the workdir is newer than the last copy
// — that is the only cover for work done outside an agent (a `sed`, a `rm`).
// Restoring one streams the tar back into the workdir (detail view → Checkpoint
// timeline → Restore), which overwrites what the backup holds and leaves the
// rest; the work it replaces is copied out first, so a restore can be undone.
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "../config";
import { db, logEvent } from "../db";
import { getDriver } from "../driver";
import { LONG_TASK_MS } from "../driver/types";
import { assertSafeRestore, readTar } from "./tarsafe";

const driver = getDriver();
const TAR = /\.tar$/;

export const CHECKPOINT_TRIGGERS = [
  "manual", "before-rebuild", "before-destroy", "before-restore", "stop", "periodic", "legacy",
] as const;
export type CheckpointTrigger = (typeof CHECKPOINT_TRIGGERS)[number];
const TRIGGER_SET: Record<CheckpointTrigger, true> = {
  manual: true, "before-rebuild": true, "before-destroy": true, "before-restore": true,
  stop: true, periodic: true, legacy: true,
};
const triggerOf = (value: unknown): CheckpointTrigger =>
  typeof value === "string" && TRIGGER_SET[value as CheckpointTrigger] ? value as CheckpointTrigger : "legacy";
const VALID_FILE = /^[0-9A-Za-z][0-9A-Za-z.:_-]*\.tar$/;

function cleanLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return label || null;
}

export interface WorkdirBackup {
  /** file name, `2026-12-01T13-04-22.123Z.tar` */
  file: string;
  /** absolute path on this machine */
  path: string;
  bytes: number;
  /** when it was taken (the file's mtime), ISO */
  at: string;
  /** user-facing name; null means show the trigger */
  label: string | null;
  /** why the checkpoint was made */
  trigger: CheckpointTrigger;
  /** pinned checkpoints survive retention pruning */
  pinned: boolean;
}

interface CheckpointRow { file: string; label: string | null; trigger: string; pinned: number }

function checkpointRows(projectId: string): CheckpointRow[] {
  return db.query<CheckpointRow, [string]>(
    "SELECT file, label, trigger, pinned FROM workdir_checkpoints WHERE project_id = ?").all(projectId);
}

function recordCheckpoint(projectId: string, file: string, trigger: CheckpointTrigger, label: string | null): void {
  db.query(
    `INSERT INTO workdir_checkpoints (project_id, file, label, trigger, pinned)
     VALUES (?, ?, ?, ?, 0)
     ON CONFLICT(project_id, file) DO UPDATE SET label = excluded.label, trigger = excluded.trigger`,
  ).run(projectId, file, label, trigger);
}

function removeCheckpointRow(projectId: string, file: string): void {
  db.query("DELETE FROM workdir_checkpoints WHERE project_id = ? AND file = ?").run(projectId, file);
}

export const backupRoot = () => join(config.dataDir, "backups");
/** Where a project's backups are kept: `~/.sadbox/backups/projects/<project id>/`.
 *  Keyed by id (never the reusable project name), and namespaced apart from
 *  the supervisor's own database copies in `backups/db`. */
export const backupsFor = (projectId: string) => join(backupRoot(), "projects", projectId);

// ISO, with the colons swapped for dashes: sorts as it reads
const stamp = (d = new Date()) => d.toISOString().replace(/[:]/g, "-");
/** The guest's mark of the last copy: `find -newer` against it is portable
 *  (BSD and GNU both), where `-newermt @<epoch>` is not. One per project — a
 *  shared one would compare a project's workdir against another's copy. */
const marker = (projectId: string) => join(dirname(config.guestNetEnvFile), `last-backup-${projectId}`);

/** One-time move of a pre-id backup folder (`backups/<name>`) to the project-id
 *  folder. Only archives newer than the live project's own creation are moved:
 *  an older one may belong to a destroyed project whose name was reused. */
export function migrateLegacyBackups(): number {
  const rows = db.query<{ id: string; name: string; created_at: string }, []>(
    "SELECT id, name, created_at FROM projects WHERE state != 'destroyed'").all();
  let moved = 0;
  for (const p of rows) {
    const legacy = join(backupRoot(), p.name);
    const dest = backupsFor(p.id);
    if (existsSync(dest) || !existsSync(legacy)) continue;
    const raw = String(p.created_at);
    const since = Date.parse(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`) - 1000;
    let files: string[];
    try { files = readdirSync(legacy).filter((f) => TAR.test(f)); } catch { continue; }
    const own = files.filter((f) => {
      try { return statSync(join(legacy, f)).mtimeMs >= since; } catch { return false; }
    });
    if (!own.length) continue;
    try { mkdirSync(dest, { recursive: true, mode: 0o700 }); } catch { continue; }
    for (const f of own) {
      try { renameSync(join(legacy, f), join(dest, f)); moved++; } catch {}
    }
  }
  return moved;
}

/** The project's checkpoints, newest first. Archives without metadata (made
 *  before the checkpoint table existed) appear as legacy checkpoints. */
export function listCheckpoints(projectId: string): WorkdirBackup[] {
  const dir = backupsFor(projectId);
  let names: string[];
  try { names = readdirSync(dir).filter((f) => TAR.test(f)); } catch { names = []; }
  const rows = new Map(checkpointRows(projectId).map((r) => [r.file, r]));
  const present = new Set<string>();
  const out: WorkdirBackup[] = [];
  for (const file of names) {
    const path = join(dir, file);
    try {
      const s = statSync(path);
      present.add(file);
      const row = rows.get(file);
      out.push({
        file, path, bytes: s.size, at: s.mtime.toISOString(),
        label: row ? cleanLabel(row.label) : null,
        trigger: triggerOf(row?.trigger),
        pinned: row?.pinned === 1,
      });
    } catch {}
  }
  for (const file of rows.keys()) if (!present.has(file)) removeCheckpointRow(projectId, file);
  return out.sort((a, b) => (a.file < b.file ? 1 : -1)); // the name is an ISO time
}

/** Compatibility name for the existing backups API. */
export function listBackups(projectId: string): WorkdirBackup[] {
  return listCheckpoints(projectId);
}

/** A copy that produces no data for this long is stalled (a wedged guest or
 *  agent), not slow. The stop path must still be able to reach the VM. */
const STREAM_IDLE_MS = 30_000;

/** Stream a guest command's stdout into a host file, a chunk at a time, so a
 *  large workdir is never held in the supervisor's memory. */
function streamToFile(ref: string, cmd: string, dest: string): Promise<number> {
  const s = driver.stream(ref, cmd);
  const out = createWriteStream(dest);
  let bytes = 0;
  let pending: Promise<void> = Promise.resolve();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { stalled = true; s.kill(); }, STREAM_IDLE_MS);
  };
  const closed = new Promise<void>((resolve) => s.onClose(resolve));
  arm();
  s.onData((chunk) => {
    arm();
    bytes += chunk.byteLength;
    pending = pending.then(() => new Promise<void>((ok) => out.write(chunk, () => ok())));
  });
  return closed.then(async () => {
    if (timer) clearTimeout(timer);
    if (stalled) {
      out.destroy();
      throw new Error(`the workdir copy stalled (no data for ${STREAM_IDLE_MS / 1000} s)`);
    }
    await pending;
    await new Promise<void>((ok, no) => out.end((e?: Error | null) => (e ? no(e) : ok())));
    return bytes;
  });
}

/** Keep all pinned checkpoints plus the newest `config.backupKeep` unpinned
 *  ones, never deleting `protectFile` (the archive a restore is about to read). */
function pruneBackups(projectId: string, protectFile?: string): void {
  if (config.backupKeep <= 0) return;
  const kept = listCheckpoints(projectId);
  const keep = new Set(kept.filter((b) => b.pinned).map((b) => b.file));
  let unpinnedKept = 0;
  for (const b of kept) {
    if (b.pinned) continue;
    if (unpinnedKept < config.backupKeep) { keep.add(b.file); unpinnedKept++; }
  }
  if (protectFile) keep.add(protectFile);
  for (const old of kept) {
    if (keep.has(old.file)) continue;
    try { rmSync(old.path, { force: true }); } catch {}
    removeCheckpointRow(projectId, old.file);
  }
}

export interface BackupOptions {
  projectId: string;
  /** the VM's ref */
  ref: string;
  /** why this checkpoint is being made; defaults to manual for direct calls */
  trigger?: CheckpointTrigger;
  label?: string | null;
}

/** Copy the VM's workdir to a tar on this machine, keeping the newest few.
 *
 *  `undefined` when there is no VM to read (nothing can be lost), `null` when
 *  the workdir held nothing to save. Throws when the VM is there but cannot be
 *  read — a rebuild or a destroy decides what that means for it. */
export async function backupWorkdir(o: BackupOptions, opts: { protectFile?: string } = {}): Promise<WorkdirBackup | null | undefined> {
  const state = (await driver.inspect(o.ref)).state;
  if (state === "unknown") return undefined;
  if (config.backupKeep <= 0) return undefined;
  // a stopped VM can be read: start it, the caller is about to replace it anyway
  if (state !== "running") await driver.start(o.ref);

  const dir = backupsFor(o.projectId);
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
  const entries = readTar(path);
  if (!entries) {
    rmSync(path, { force: true });
    throw new Error(`the workdir archive could not be read back (${bytes} bytes)`);
  }
  // macOS tar may add an AppleDouble metadata entry for the root directory;
  // neither that nor "." is workdir content.
  if (entries.every((e) => e.name === "./" || e.name === "." || e.name === "._.")) {
    rmSync(path, { force: true });
    logEvent(o.projectId, "workdir.backup", "nothing in the workdir to keep");
    return null;
  }
  const trigger = o.trigger ?? "manual";
  const label = cleanLabel(o.label);
  recordCheckpoint(o.projectId, file, trigger, label);
  pruneBackups(o.projectId, opts.protectFile);
  // what a stop compares against: anything in the workdir newer than this is
  // work the last copy does not have
  await driver.exec(o.ref, ["sh", "-c",
    `mkdir -p ${dirname(marker(o.projectId))} && touch ${marker(o.projectId)}`], { timeoutMs: 10_000 }).catch(() => {});
  logEvent(o.projectId, "workdir.backup", `${entries.length} entr${entries.length === 1 ? "y" : "ies"}, ${Math.round(bytes / 1024)} KB → ${path}`);
  return { file, path, bytes, at: new Date().toISOString(), label, trigger, pinned: false };
}

export interface RestoreOptions extends BackupOptions {
  /** file name inside the project's backup folder */
  file: string;
}

/** Put a backup back into the VM's workdir. The tar's own paths decide what is
 *  written; files the backup does not hold are left alone, and the work that is
 *  there now is copied out first so a restore can be undone too. Needs the VM;
 *  a stopped one is started. */
export async function restoreBackup(o: RestoreOptions): Promise<{ entries: number; kept: WorkdirBackup | null }> {
  const dir = backupsFor(o.projectId);
  if (!VALID_FILE.test(o.file)) throw new Error("not a backup file name");
  const path = join(dir, o.file);
  if (!existsSync(path)) throw new Error("no such backup");
  const entries = readTar(path);
  if (!entries) throw new Error("this backup cannot be read (a torn tar)");
  try { assertSafeRestore(entries); }
  catch (e) { throw new Error(`this backup cannot be restored: ${e instanceof Error ? e.message : e}`); }

  const state = (await driver.inspect(o.ref)).state;
  if (state === "unknown") throw new Error("this project's VM no longer exists — rebuild it before restoring into it");
  if (state !== "running") await driver.start(o.ref);

  // what is in the VM now is as worth keeping as what is going back, but the
  // archive being restored is pinned against retention pruning
  const kept = await backupWorkdir({
    projectId: o.projectId, ref: o.ref, trigger: "before-restore",
  }, { protectFile: o.file }).catch((e) => {
    logEvent(o.projectId, "workdir.backup.error", `before restore: ${e instanceof Error ? e.message : e}`);
    return null;
  });
  if (!existsSync(path)) throw new Error("no such backup (it was pruned before the restore)");
  const r = await driver.execWithStdin(
    o.ref,
    `tar -xf - -C ${config.guestWorkdir} --no-same-owner --no-same-permissions`,
    Bun.file(path),
    { timeoutMs: LONG_TASK_MS },
  );
  if (r.exitCode !== 0) throw new Error(`could not unpack the backup in the VM: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  logEvent(o.projectId, "workdir.restore", `${entries.length} entr${entries.length === 1 ? "y" : "ies"} from ${o.file}${kept ? ` (the work before it kept at ${kept.path})` : ""}`);
  return { entries: entries.length, kept: kept ?? null };
}

/** Rename or pin/unpin a checkpoint. Creates the metadata row for a legacy
 *  archive the first time it is changed. */
export function updateCheckpoint(projectId: string, file: string, patch: { label?: string | null; pinned?: boolean }): WorkdirBackup {
  if (!VALID_FILE.test(file)) throw new Error("not a backup file name");
  const path = join(backupsFor(projectId), file);
  if (!existsSync(path)) throw new Error("no such checkpoint");
  const current = listCheckpoints(projectId).find((c) => c.file === file)!;
  const label = patch.label === undefined ? current.label : cleanLabel(patch.label);
  const pinned = patch.pinned === undefined ? current.pinned : Boolean(patch.pinned);
  db.query(
    `INSERT INTO workdir_checkpoints (project_id, file, label, trigger, pinned)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, file) DO UPDATE SET label = excluded.label, pinned = excluded.pinned`,
  ).run(projectId, file, label, current.trigger, pinned ? 1 : 0);
  return listCheckpoints(projectId).find((c) => c.file === file)!;
}

export function deleteCheckpoint(projectId: string, file: string): void {
  if (!VALID_FILE.test(file)) throw new Error("not a backup file name");
  const path = join(backupsFor(projectId), file);
  if (!existsSync(path)) throw new Error("no such checkpoint");
  rmSync(path, { force: true });
  removeCheckpointRow(projectId, file);
}

// projects a copy is being taken of right now: the stop path and the periodic
// loop can both reach for the same one, and one copy is enough
const copying = new Set<string>();

/** A stop (or the periodic pass) is a quiet moment: keep the workdir if anything
 *  changed since the last copy. What an agent wrote is in its own journal; this
 *  catches the changes it did not make — a `sed`, a `rm`, a script that wrote
 *  into the workdir. */
export async function snapshotOnStop(o: BackupOptions): Promise<WorkdirBackup | null | undefined> {
  if (config.backupKeep <= 0) return undefined;
  if (copying.has(o.projectId)) return null;
  copying.add(o.projectId);
  try {
    const state = (await driver.inspect(o.ref)).state;
    if (state !== "running") return undefined; // nothing to read (a stop path that already went down)
    const r = await driver.exec(o.ref, ["sh", "-c",
      `find ${config.guestWorkdir} -newer ${marker(o.projectId)} -print -quit 2>/dev/null`], { timeoutMs: 20_000 }).catch(() => null);
    // only a clean "nothing is newer" answer skips the copy; a failed query does not
    if (r && r.exitCode === 0 && !r.stdout.trim()) return null;
    return await backupWorkdir({ ...o, trigger: o.trigger ?? "stop" });
  } finally { copying.delete(o.projectId); }
}

/** One pass of the periodic snapshot: the running projects whose workdir
 *  changed since its last copy get one. Returns how many copies were made. */
export async function snapshotPass(targets: { id: string; ref: string }[]): Promise<number> {
  let made = 0;
  for (const t of targets) {
    try {
      if (await snapshotOnStop({ projectId: t.id, ref: t.ref, trigger: "periodic" })) made++;
    } catch (e) {
      logEvent(t.id, "workdir.backup.error", `periodic snapshot: ${e instanceof Error ? e.message : e}`);
    }
  }
  return made;
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** Every SADBOX_BACKUP_EVERY_MIN minutes, copy the workdir of each running
 *  project that changed. `targets` is read at each pass, so a project created,
 *  stopped or destroyed meanwhile is simply not in it. */
export function startSnapshotLoop(targets: () => { id: string; ref: string }[]): void {
  if (timer || config.backupEveryMin <= 0) return;
  const every = config.backupEveryMin * 60_000;
  let busy = false;
  const tick = () => {
    if (!busy) {
      busy = true;
      snapshotPass(targets())
        .catch(() => {})
        .finally(() => { busy = false; });
    }
    timer = setTimeout(tick, every);
  };
  timer = setTimeout(tick, 60_000); // a minute after boot, not during it
}
