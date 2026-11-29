// Push: the other direction of Sync back — copy the project's folder on this
// machine into the VM's workdir, the way a create copies it in: the folder's
// files (a repository's tracked and untracked-but-not-ignored ones, any other
// folder's every file minus build output), never its .git — and never an env
// file (envfiles.ts). Nothing is committed in the VM: what arrives shows up
// there as uncommitted changes on the project's branch.
//
// Only files whose content differs from the VM's travel, so an unchanged file
// keeps its timestamp (dev servers in the VM do not all reload). A file the
// folder no longer has is left in the VM. What is never overwritten without
// `force` is work in the VM that exists nowhere else: a file with uncommitted
// changes there (or a new one the agent has not committed). The push then
// stops and says which files are in the way.
//
// S-02: size and mtime are compared first, and only candidates are hashed;
// an unchanged push therefore reads a few stats instead of every byte on both
// sides. The archive is streamed into the guest, not held in host memory, and
// a large copy reports progress.
import { existsSync, lstatSync } from "fs";
import { join } from "path";
import { config } from "../config";
import { logEvent } from "../db";
import { getDriver } from "../driver";
import { LONG_TASK_MS } from "../driver/types";
import { getProject, refFor, syncFolderOf, touchBranch } from "./projects";
import { invalidateGuestProbe } from "./probecache";
import { countBytes } from "./transfer";
import { isEnvFile } from "./envfiles";
import { isGitRepo } from "./sync";
import { gitConfigFor } from "./wsl";
import { loadIgnore, plainFiles } from "./ignore";

const driver = getDriver();
const WD = config.guestWorkdir;

/** The folder's files, relative to it, as a create would copy them. */
async function folderFiles(folder: string): Promise<string[]> {
  const plain = !(await isGitRepo(folder));
  const ignore = loadIgnore(folder, { plain });
  if (plain) return plainFiles(folder, ignore);
  const ls = Bun.spawn(["git", ...gitConfigFor(folder), "-C", folder, "ls-files", "-coz", "--exclude-standard"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(ls.stdout).text();
  if ((await ls.exited) !== 0) throw new Error("git ls-files failed on the folder");
  const names = [...new Set(out.split("\0").filter(Boolean))]; // -c and -o can both list a path
  // tracked but deleted from the folder, or a directory: nothing to copy
  return names.filter((n) => {
    if (ignore.ignores(n)) return false;
    try { const s = lstatSync(join(folder, n)); return s.isFile() || s.isSymbolicLink(); } catch { return false; }
  });
}

/** path → blob id of each regular file listed, read straight from disk. */
function blobIds(stdout: string, paths: string[]): Map<string, string> {
  const ids = stdout.split("\n");
  return new Map(paths.map((p, i) => [p, ids[i]]));
}

/** "hash<TAB>path" lines (the guest's hash-object | paste output) → path → hash. */
function pairIds(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab > 0) out.set(line.slice(tab + 1), line.slice(0, tab));
  }
  return out;
}

// In the VM: size, mtime and type of every listed path (NUL-separated), then
// the workdir's uncommitted paths ("XY path" — renames as add + delete). A
// stat is far cheaper than hashing, and mtime+size is what the push compares
// first; only candidates go through hash-object (HASH_SCRIPT).
const STAT_SCRIPT =
  `cd ${WD} || exit 1; tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT; cat > "$tmp/list"; ` +
  `if stat -c %s . >/dev/null 2>&1; then ` +
  `xargs -0 stat -c '%s\\t%Y\\t%F\\t%n' < "$tmp/list" 2>/dev/null || true; ` +
  `else xargs -0 stat -f '%z\\t%m\\t%HT\\t%N' < "$tmp/list" 2>/dev/null || true; fi; ` +
  `echo @@status; git status --porcelain=v1 -z --untracked-files=all --no-renames | tr '\\0' '\\n'`;

// In the VM: blob ids of the candidate paths that are regular files there.
const HASH_SCRIPT =
  `cd ${WD} || exit 1; tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT; cat > "$tmp/list"; ` +
  `while IFS= read -r f; do if [ -f "$f" ] && [ ! -L "$f" ]; then printf '%s\\n' "$f"; fi; done < "$tmp/list" > "$tmp/have"; ` +
  `git hash-object --no-filters --stdin-paths < "$tmp/have" | paste - "$tmp/have"`;

interface HostStat { size: number; mtime: number; file: boolean }

/** The VM's regular files from the stat probe, and its uncommitted paths. */
function parseStat(out: string): { stats: Map<string, { size: number; mtime: number }>; dirty: Set<string> } {
  const [filesPart = "", statusPart = ""] = out.split("@@status\n");
  const stats = new Map<string, { size: number; mtime: number }>();
  for (const line of filesPart.split("\n")) {
    const [size, mtime, type, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (!path || !type?.toLowerCase().includes("regular")) continue;
    const s = Number(size), m = Number(mtime);
    if (Number.isFinite(s) && Number.isFinite(m)) stats.set(path, { size: s, mtime: m });
  }
  const dirty = new Set(statusPart.split("\n").filter((l) => l.length > 3).map((l) => l.slice(3)));
  return { stats, dirty };
}

export async function pushProject(id: string, opts?: { force?: boolean }) {
  const p = getProject(id);
  if (!p || p.state === "destroyed") throw new Error("project not found");
  const folder = syncFolderOf(p);
  if (!folder) throw new Error("this project has no local folder to push from — connect one on the project's page");
  if (!existsSync(folder)) throw new Error(`the folder no longer exists: ${folder}`);
  const ref = refFor(p.name);
  if ((await driver.inspect(ref)).state !== "running") throw new Error("start the VM first — the files are copied into it");

  // a name with a line break or a tab cannot go through the line/tab-based
  // probes; rare enough to report and skip
  const all = await folderFiles(folder);
  const excluded = all.filter(isEnvFile);
  const skipped = all.filter((n) => !isEnvFile(n) && (n.includes("\n") || n.includes("\t")));
  const files = all.filter((n) => !isEnvFile(n) && !n.includes("\n") && !n.includes("\t"));

  const host = new Map<string, HostStat>();
  for (const n of files) {
    try {
      const s = lstatSync(join(folder, n));
      host.set(n, { size: s.size, mtime: Math.floor(s.mtimeMs / 1000), file: s.isFile() });
    } catch { /* gone since the listing */ }
  }

  // 1. what the VM already holds, and what it has uncommitted
  const probe = await driver.execWithStdin(ref, STAT_SCRIPT,
    new Blob([files.map((n) => n + "\0").join("")]), { timeoutMs: LONG_TASK_MS });
  if (probe.exitCode !== 0 || !probe.stdout.includes("@@status")) {
    throw new Error(`could not read the VM's workdir: ${probe.stderr.trim() || probe.stdout.trim()}`);
  }
  const { stats: there, dirty } = parseStat(probe.stdout);

  // 2. size + mtime first: only these need a hash (a symlink is always copied;
  //    a file with uncommitted changes in the VM is checked too)
  const candidates = files.filter((n) => {
    const h = host.get(n);
    if (!h) return false;
    if (!h.file) return true;
    const v = there.get(n);
    return !v || v.size !== h.size || v.mtime !== h.mtime || dirty.has(n);
  });

  let changed: string[] = [];
  if (candidates.length) {
    const regular = candidates.filter((n) => host.get(n)?.file);
    const hash = Bun.spawn(["git", ...gitConfigFor(folder), "hash-object", "--no-filters", "--stdin-paths"], {
      cwd: folder, stdin: new Blob([regular.map((n) => n + "\n").join("")]), stdout: "pipe", stderr: "pipe",
    });
    const [hashOut, hashErr, hashCode] = await Promise.all([new Response(hash.stdout).text(), new Response(hash.stderr).text(), hash.exited]);
    if (hashCode !== 0) throw new Error(`could not read the folder's files: ${hashErr.trim()}`);
    const here = blobIds(hashOut, regular);
    const vmHash = regular.length
      ? pairIds((await driver.execWithStdin(ref, HASH_SCRIPT,
          new TextEncoder().encode(regular.map((n) => n + "\n").join("")), { timeoutMs: LONG_TASK_MS })).stdout)
      : new Map<string, string>();
    changed = candidates.filter((n) => !host.get(n)?.file || here.get(n) !== vmHash.get(n));
  }

  const blocking = changed.filter((n) => dirty.has(n));
  let applied: "copied" | "current" | "not-applied";
  if (!changed.length) applied = "current";
  else if (blocking.length && !opts?.force) applied = "not-applied";
  else {
    // 3. copy them in, as a create does, streaming the archive
    const total = changed.reduce((sum, n) => sum + (host.get(n)?.size ?? 0), 0);
    const names = new Blob([changed.map((n) => n + "\0").join("")]);
    const tar = Bun.spawn(["tar", "--no-xattrs", "--null", "-C", folder, "-T", "-", "-cf", "-"], {
      stdin: names, stdout: "pipe", stderr: "pipe",
    });
    const tarErrP = new Response(tar.stderr).text(); // drained while it runs
    let lastPct = 0;
    const stream = total > 64 * 1024 * 1024
      ? countBytes(tar.stdout, Math.max(1 << 20, Math.floor(total / 10)), (sent) => {
          const pct = Math.min(100, Math.floor((sent / total) * 100));
          if (pct >= lastPct + 10) { lastPct = pct; logEvent(id, "push.progress", `${pct}%`); }
        })
      : tar.stdout;
    let cp;
    try {
      cp = await driver.execWithStdin(ref, `mkdir -p ${WD} && tar -xf - -C ${WD}`, stream, { timeoutMs: LONG_TASK_MS });
    } catch (e) {
      try { tar.kill(); } catch {}
      await tar.exited.catch(() => {});
      throw e;
    }
    // the guest stopped reading: kill tar before waiting on it, or it may stay
    // blocked writing into a pipe nobody drains
    if (cp.exitCode !== 0) { try { tar.kill(); } catch {} }
    const tarErr = await tarErrP;
    const tarCode = await tar.exited.catch(() => -1);
    if (cp.exitCode !== 0 || tarCode !== 0) {
      throw new Error(`copy into the VM failed: ${cp.stderr.trim() || tarErr.trim() || `exit ${cp.exitCode}`}`);
    }
    applied = "copied";
    invalidateGuestProbe(ref); // workdir size / dirty count just changed
  }

  touchBranch(id); // the branch is unchanged, but its display need not wait for a refresh
  logEvent(id, "push", `${folder} → VM: ${applied} · ${applied === "copied" ? changed.length : 0} file(s)` +
    (blocking.length && applied === "not-applied" ? ` (${blocking.length} in the way)` : "") +
    (opts?.force && blocking.length ? " (forced)" : ""));
  return {
    folder,
    applied,
    changed: applied === "copied" ? changed : [], // the files written in the VM
    blocking: applied === "not-applied" ? blocking : [], // uncommitted work in the VM — `force` overwrites it
    forced: !!opts?.force && applied === "copied" && blocking.length > 0,
    excluded,      // env files, never pushed
    skipped,       // names this push cannot carry (a line break or tab in them)
  };
}
