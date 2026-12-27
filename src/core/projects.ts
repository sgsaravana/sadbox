import { existsSync, realpathSync, statSync } from "fs";
import { rm } from "fs/promises";
import { join } from "path";
import { config } from "../config";
import { db, logEvent, logEvents } from "../db";
import { getDriver } from "../driver";
import { LONG_TASK_MS, type ProjectInfo, type ProjectStats } from "../driver/types";
import { injectVault, setProjectItems, purgeProjectVault } from "./vault";
import { wsEgressEnabled } from "./flags";
import { repeatableGuestExec } from "./guestops";
import { recordResourceSample, resourceSamples, RESOURCE_RANGE_MS } from "./resources";
import { publishState } from "./live";
import { getSettings, validCpus, validMemoryMB } from "./settings";
import { installGuestProxy, writeGuestNetEnv, openProjectSocket, closeProjectSocket, redialProjectSocket } from "../net/proxy";
import { forgetGuestTools, restartGuestRelay } from "../net/guest";
import { forgetGuestBridge, warmGuestBridge } from "../net/bridge";
import { purgeProjectNet } from "../net/rules";
import { clearProjectApprovals } from "../net/approvals";
import { clearProjectFeed } from "../net/events";
import { purgeProjectForwards } from "../net/forwards";
import { purgeProjectNamedRoutes, syncProjectRouteHosts } from "../net/routes";
import { purgeProjectLinks } from "../net/links";
import { duringSetup } from "../net/setup";
import { redactUrl } from "../net/wsurl";
import { type ToolInfo } from "./toolchain";
import { ensureBaseImage } from "./baseimage";
import { isEnvFile } from "./envfiles";
import { displayHostPath, gitConfigFor, normalizeHostPath } from "./wsl";
import { adoptHistory, copyOutHistory, historyLinkScript, historyOwnScript, prepareHistory } from "./history";
import { captureWorkspace, forgetWorkspace, restoreWorkspace } from "./workspace";
import { backupWorkdir, backupsFor, listBackups, snapshotOnStop } from "./backups";
import { applyLoginsQuietly, loginTick, purgeProjectLogins } from "./logins";
import { applyAgentSettingsQuietly, captureAgentSettingsIfRunning, purgeProjectSettings } from "./agentsettings";
import { forgetInspect, forgetToolchain, forgetVitals, inspectCached, liveStats, liveToolchain, QUERY_TIMEOUT_MS } from "./vitals";
import { guestProbeSnapshot, invalidateGuestProbe, kv, peekGuestProbe, probeAgeMsOf } from "./probecache";
import { checkConnection, connectionStatus, forgetConnection, noteConnectionFailure, noteConnectionOk } from "./connectivity";
import { countBytes } from "./transfer";
import { loadIgnore, plainFiles } from "./ignore";
import { gitTokenForCreate, hasGitToken, hasGitTokenMap, migrateGitToken, setProjectGitToken } from "./gittoken";
import {
  guestAppVersion, installAppInGuest, normalizeAppIds, optionalApp, optionalAppProbe,
  optionalAppsFromGuest, provisionApps, removeAppFromGuest, startAppInGuest, storedAppIds,
  updateAppInGuest,
} from "./apps";

const driver = getDriver();

// One lifecycle operation per project at a time. A single set covers create,
// start, stop, restart, rebuild, destroy, memory/CPU changes and app changes —
// overlapping operations on one VM were previously allowed to race.
const projectOps = new Map<string, symbol>();

function claimProject(id: string): symbol {
  if (projectOps.has(id)) throw new Error("this project is busy — try again in a moment");
  const token = Symbol(id);
  projectOps.set(id, token);
  return token;
}

function releaseProject(id: string, token: symbol): void {
  if (projectOps.get(id) === token) projectOps.delete(id);
}

/** A VM was (re)created, started, stopped or destroyed: nothing cached about
 *  it — its state, its entry in the list, its guest readings — still applies. */
function forgetVm(ref: string): void {
  forgetVitals(ref);
  forgetConnection(ref);
  dfCache.delete(ref);
  forgetLiveList();
}

export interface ProjectRow {
  id: string;
  name: string;
  image: string;
  state: string;
  source_path: string;
  source_branch: string | null;
  base_sha: string | null;
  last_synced_sha: string | null;
  apps: string;
  optional_apps: string;      // JSON array of catalog app ids (core/apps.ts)
  git_remote: string | null;
  git_token_enc: string | null;
  sync_path: string | null;   // local folder connected to a cloned project (sync target only)
  branch: string | null;      // checked out in the VM when last seen (null: never asked)
  memory_mb: number | null;   // the VM's memory (null: created before this was recorded)
  cpus: number | null;        // the VM's vCPUs (null: created before this was recorded)
  net_cutoff: number;         // 1 = all egress refused by the proxy (see net/cutoff.ts)
  ws_egress_until: number | null; // outbound-WebSocket grant, epoch ms (see net/wsgrant.ts)
  history_mounted: number;    // 1 = agent history is mounted from the store (core/history.ts)
  history_key: string | null; // the store folder (NULL = this project's id; a name for pre-v0.9 rows)
  empty: number;              // 1 = no folder, no remote: an empty workdir to clone into
  error: string | null;
  created_at: string;
  last_used_at: string | null; // last opened in the dashboard, terminal or editor
}

export interface GitSetup {
  remote: string;
  token?: string;
}

export const refFor = (name: string) => `sadbox-${name}`;
/** The local folder a project's work is synced into: the folder it was created
 *  from, or one connected later to a project cloned from a git URL. */
export const syncFolderOf = (p: Pick<ProjectRow, "source_path" | "sync_path">) => p.source_path || p.sync_path || "";
export const branchFor = (name: string) => `sadbox/${name}`;
/** An empty project: no local folder, no git remote — the VM starts with an
 *  empty workdir, and you clone what you need into it from the terminal (with
 *  the vault's tokens, through the git credential helper — net/guest.ts). */
export const isEmptyProject = (p: Pick<ProjectRow, "empty">) => p.empty === 1;

/** How a workdir came to be: a local folder, a clone of a remote at create, a
 *  workdir that was given an origin later, or nothing yet. */
export type SourceKind = "folder" | "clone" | "workdir" | "empty";
export function sourceKindOf(p: Pick<ProjectRow, "source_path" | "git_remote" | "source_branch">): SourceKind {
  if (p.source_path) return "folder";
  if (!p.git_remote) return "empty";
  // a clone records the remote's default branch as the base it started from
  return p.source_branch ? "clone" : "workdir";
}

/** Repositories the guest probe found in the workdir — the ones cloned into a
 *  workdir that is not a repository itself: dir, branch, origin. */
export function reposFromProbe(guest: Record<string, string>): { dir: string; branch: string | null; remote: string | null }[] {
  return (guest.git_repos ?? "").split("|").filter(Boolean).map((rec) => {
    const [dir = "", branch = "", remote = ""] = rec.split("\t");
    return { dir, branch: branch || null, remote: remote ? redactRemoteUrl(remote) : null };
  }).filter((r) => r.dir);
}

/** When this supervisor last set a workdir's origin or made it a repository.
 *  A probe older than that describes the workdir before the change, so it must
 *  not be read back as "the VM has no origin". */
const remoteChangedAt = new Map<string, number>();

/** What the VM says about the workdir's origin decides the project's record:
 *  someone may have added or changed `origin` in the terminal, and that is what
 *  the page, the vault's token binding and a Rebuild should follow. A workdir
 *  repository with an origin is also something a Rebuild can come back from, so
 *  the project is no longer "empty" once it has one. */
export function remoteAdoption(
  p: Pick<ProjectRow, "git_remote" | "empty" | "source_path">,
  vm: { workdirRepo: boolean; origin: string | null },
): { git_remote: string | null; empty: number } | null {
  if (!vm.workdirRepo) return null;              // nothing to follow
  if (vm.origin === p.git_remote) return null;   // the record already agrees
  // without a folder and an origin there is no source a Rebuild can come back
  // from, so the project is empty again
  const empty = p.source_path ? p.empty : vm.origin ? 0 : 1;
  return { git_remote: vm.origin, empty };
}

/** Host git is fast; a hook or a network filesystem can still hang it, so a
 *  call is given 60 s and killed rather than holding a request forever. */
const HOST_GIT_TIMEOUT_MS = 60_000;
async function hostGit(repo: string, args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["git", ...gitConfigFor(repo), "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, HOST_GIT_TIMEOUT_MS);
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) return { code: 124, out: `git did not finish within ${HOST_GIT_TIMEOUT_MS / 1000} s` };
    return { code, out: code === 0 ? out.trim() : err.trim() };
  } finally {
    clearTimeout(timer);
  }
}

async function imageExists(image: string): Promise<boolean> {
  return (await driver.images.recipe(image)) !== undefined;
}

/** Is `folder` itself the root of a git repository with a commit? A folder
 *  inside another repository, a repository with nothing committed yet, and a
 *  plain folder are all copied as plain files instead (and committed in the VM). */
async function sourceIsRepo(folder: string): Promise<boolean> {
  const top = await hostGit(folder, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return false;
  try { if (realpathSync(top.out) !== realpathSync(folder)) return false; } catch { return false; }
  return (await hostGit(folder, ["rev-parse", "--verify", "HEAD"])).code === 0;
}

/** The image a new VM boots from: the base image, first brought up to date
 *  with its recipe (so tools added to it since reach the VM). Should that build
 *  fail — offline, say — the image there is still used, and `note` says so. */
async function resolveImage(note: (msg: string) => void): Promise<string> {
  try {
    await ensureBaseImage(note);
  } catch (e) {
    note(`${e instanceof Error ? e.message : e}\nusing the existing image`);
  }
  for (const img of [config.baseImage, ...config.baseImageFallbacks]) {
    if (await imageExists(img)) return img;
  }
  return config.baseImage; // create() will surface a clear error if it's missing
}

/** A source folder being streamed into a VM. `stream` is the tar archive as it
 *  is produced — not buffered — and `done` settles with tar's exit code once
 *  the consumer has read it all. `cancel` stops tar when the guest side fails,
 *  so nothing is left writing into a pipe nobody reads. */
export interface SourceCopy {
  stream: ReadableStream<Uint8Array>;
  done: Promise<number>;
  cancel: () => void;
  trackedEnv: string[];
  plain: boolean;
  files: number;
  bytes: number;
}

/** Tar up the source folder (spike B + C recipes). A repository: tracked +
 *  untracked-but-not-ignored files, plus .git for full history. Any other
 *  folder (plain, or a repository with no commit yet) is copied as every file
 *  it holds, minus build output and whatever its `.gitignore`/`.sadboxignore`
 *  names. Never an env file, tracked or not (envfiles.ts). Returns the env
 *  files the repository tracks too: missing from the copy, they must be marked
 *  so git in the VM does not take them for deleted (see markEnvFilesSkipped),
 *  and whether the folder was copied as plain files (provisionVM commits them
 *  in the VM so its workdir is still a repository).
 *  The name list is materialized first — tar reads it from stdin (-T -)
 *  while the archive streams out on stdout. */
export async function tarSource(
  sourcePath: string,
  onProgress?: (sent: number) => void,
): Promise<SourceCopy> {
  const plain = !(await sourceIsRepo(sourcePath));
  const ignore = loadIgnore(sourcePath, { plain });
  const ls = async (...args: string[]) => {
    const list = Bun.spawn(["git", ...gitConfigFor(sourcePath), "-C", sourcePath, "ls-files", "-z", ...args], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(list.stdout).text();
    if ((await list.exited) !== 0) throw new Error("git ls-files failed on source folder");
    return out.split("\0").filter(Boolean);
  };
  const tracked = plain ? [] : await ls("-c");
  const listed = plain
    ? plainFiles(sourcePath, ignore)
    : [...new Set([...tracked, ...await ls("-o", "--exclude-standard")])].filter((n) => !ignore.ignores(n));
  // how much is travelling, for a progress line (symlinks and .git are not counted)
  let bytes = 0;
  for (const n of listed) { try { bytes += statSync(join(sourcePath, n)).size; } catch {} }
  // .git rides in the NUL-separated name list — bsdtar stops option parsing
  // at the first positional arg, so everything must stay an option
  const names = new TextEncoder().encode(
    [...listed.filter((n) => !isEnvFile(n)), ...(plain ? [] : [".git"])].map((n) => n + "\0").join(""),
  );
  const tar = Bun.spawn(
    ["tar", "--no-xattrs", "--null", "-C", sourcePath, "-T", "-", "-cf", "-"],
    {
      stdin: names,
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    },
  );
  return {
    stream: onProgress ? countBytes(tar.stdout, 16 * 1024 * 1024, onProgress) : tar.stdout,
    done: tar.exited,
    cancel: () => { try { tar.kill(); } catch {} },
    trackedEnv: tracked.filter(isEnvFile),
    plain,
    files: listed.length,
    bytes,
  };
}

/** Env files the repository tracks are left out of the VM's copy. Marked
 *  skip-worktree there, git treats them as unchanged rather than deleted — so
 *  neither a commit in the VM nor a Sync back can delete them from the folder. */
export async function markEnvFilesSkipped(ref: string, paths: string[]) {
  if (!paths.length) return;
  const r = await driver.execWithStdin(ref,
    `cd ${config.guestWorkdir} && git update-index -z --skip-worktree --stdin`,
    new TextEncoder().encode(paths.map((n) => n + "\0").join("")));
  if (r.exitCode !== 0) throw new Error(`could not leave env files out of the VM's git: ${r.stderr.trim()}`);
}

/** Make a copied plain folder a repository in the VM: its first commit, then
 *  the project's branch. An empty folder gets an empty commit, so the workdir
 *  is a repository either way. Returns that commit and the branch it was on. */
export async function commitPlainFolder(ref: string, name: string): Promise<{ base: string; branch: string }> {
  const r = await driver.exec(ref, ["sh", "-c",
    `cd ${config.guestWorkdir} && ` +
    `git init -q && ` +
    `git config user.name "sadbox project ${name}" && ` +
    `git config user.email "project@sadbox.local" && ` +
    `git add -A && git commit -q --allow-empty -m "sadbox: initial import" && ` +
    `echo "base=$(git rev-parse HEAD)" && echo "defbr=$(git rev-parse --abbrev-ref HEAD)" && ` +
    `git checkout -q -b ${branchFor(name)}`,
  ], { timeoutMs: LONG_TASK_MS });
  const base = /^base=([0-9a-f]{40,64})$/m.exec(r.stdout)?.[1];
  if (r.exitCode !== 0 || !base) {
    throw new Error(`could not commit the copied folder in the VM: ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return { base, branch: /^defbr=(\S+)$/m.exec(r.stdout)?.[1] || "HEAD" };
}

export function listProjects(): ProjectRow[] {
  const order = getSettings().projectSort === "last_used"
    ? "COALESCE(last_used_at, created_at) DESC, created_at DESC, id DESC"
    : "created_at DESC, id DESC";
  return db.query<ProjectRow, []>(
    `SELECT * FROM projects WHERE state != 'destroyed' ORDER BY ${order}`,
  ).all();
}

/** Record that a project was opened in the dashboard, terminal or editor. */
export function markProjectUsed(id: string): string | null {
  const p = getProject(id);
  if (!p || p.state === "destroyed") return null;
  db.query("UPDATE projects SET last_used_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?").run(id);
  return db.query<{ last_used_at: string }, [string]>(
    "SELECT last_used_at FROM projects WHERE id = ?",
  ).get(id)?.last_used_at ?? null;
}

export function getProject(id: string): ProjectRow | null {
  return db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE id = ?").get(id);
}

/** The one live (not destroyed) project using this name, if any. */
function projectNamed(name: string): ProjectRow | null {
  return db.query<ProjectRow, [string]>(
    "SELECT * FROM projects WHERE name = ? AND state != 'destroyed'").get(name);
}

/** Whether this row's last finished attempt was a create that failed. Those
 *  are safe to start over on the spot; a project that once ran and then failed
 *  a Rebuild keeps its row (and its work) until it is rebuilt or destroyed. */
function lastAttemptFailedCreate(id: string): boolean {
  const last = db.query<{ type: string }, [string]>(
    `SELECT type FROM events WHERE project_id = ?
       AND type IN ('create.done', 'rebuild.done', 'create.error', 'rebuild.error')
     ORDER BY id DESC LIMIT 1`,
  ).get(id);
  return last?.type === "create.error";
}

/** An entry in a project's event log (the `events` table), for the create
 *  progress view: real phases, in order, as the supervisor reaches them. */
export interface ProjectEvent { id: number; type: string; detail: string; at: string }

/** Events after `after` (an event id), oldest first. With `tail`, the newest
 *  `limit` events instead — the destroy progress uses it to start from "now". */
export function projectEvents(projectId: string, after = 0, limit = 100, tail = false): ProjectEvent[] {
  if (tail) {
    return db.query<ProjectEvent, [string, number]>(
      "SELECT id, type, detail, at FROM events WHERE project_id = ? ORDER BY id DESC LIMIT ?",
    ).all(projectId, limit).reverse();
  }
  return db.query<ProjectEvent, [string, number, number]>(
    "SELECT id, type, detail, at FROM events WHERE project_id = ? AND id > ? ORDER BY id LIMIT ?",
  ).all(projectId, after, limit);
}

function redactUrlText(raw: string): string {
  try {
    const u = new URL(raw);
    const auth = u.username || u.password ? "***@" : "";
    const red = redactUrl(u.pathname + u.search);
    return `${u.protocol}//${auth}${u.host}${red.path}`;
  } catch {
    return raw
      .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1***@")
      .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, "***");
  }
}

/** Clean command output before it goes into a project's create log: a git
 *  remote may carry a token in its URL, and error text can echo it. */
export function redactLog(text: string): string {
  return String(text)
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (url) => redactUrlText(url))
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1***@")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, "***");
}

/** A git remote as it may be logged or shown: credentials in the URL (userinfo
 *  or query) are replaced, the host and path shape stay readable. */
export function redactRemoteUrl(remote: string): string {
  return redactUrlText(String(remote ?? ""));
}

function remoteFields(remote: string | null) {
  const shown = remote ? redactRemoteUrl(remote) : null;
  return { git_remote: shown, git_remote_has_credentials: !!remote && shown !== remote };
}

/** One raw log line, shown under the "Logs" tab while a project is created. */
export function logLine(projectId: string, source: string, line: string): void {
  const text = redactLog(line).replace(/\r/g, "").replace(/\s+$/, "");
  if (!text) return;
  logEvent(projectId, `log.${source}`, text.slice(0, 8000));
}

/** Command output: one event per line, bounded so a trace cannot flood the
 *  event log, written in one transaction. */
export function logOutput(projectId: string, source: string, text: string): void {
  const lines = redactLog(text).split(/\r?\n/);
  const shown = lines.slice(0, 500);
  const rows: [string, string][] = [];
  const add = (line: string) => {
    const clean = line.replace(/\r/g, "").replace(/\s+$/, "");
    if (clean) rows.push([`log.${source}`, clean.slice(0, 8000)]);
  };
  for (const line of shown) add(line);
  if (lines.length > shown.length) add(`… ${lines.length - shown.length} more line(s)`);
  logEvents(projectId, rows);
}

/** What the workdir is, asked of the running VM: whether it is a repository of
 *  its own, and the origin it carries. A workdir that is not one (an empty
 *  project's, with repositories cloned into it) has nothing for the project's
 *  remote, sync or push to work on. */
async function workdirRepo(ref: string): Promise<{ repo: boolean; origin: string | null }> {
  const r = await driver.exec(ref, ["sh", "-c",
    `cd ${config.guestWorkdir} 2>/dev/null && ` +
    `if [ "$(git rev-parse --show-toplevel 2>/dev/null)" = "$(pwd -P)" ]; then ` +
    `printf 'repo=1\\n'; printf 'origin=%s\\n' "$(git remote get-url origin 2>/dev/null)"; fi`,
  ], { timeoutMs: QUERY_TIMEOUT_MS }).catch(() => null);
  if (!r || r.exitCode !== 0) return { repo: false, origin: null };
  const g = kv(r.stdout);
  return { repo: g.repo === "1", origin: g.origin || null };
}

/** Point the workdir's `origin` at an external remote. Its token, if any, is a
 *  proxy vault item (core/gittoken.ts): git's credential helper signs in with
 *  the placeholder, and the real token never enters the VM. */
async function configureGitRemote(ref: string, project: ProjectRow) {
  if (!project.git_remote) return;
  const url = project.git_remote;
  const setRemote =
    `cd ${config.guestWorkdir} && ` +
    `(git remote get-url origin >/dev/null 2>&1 ` +
    `&& git remote set-url origin ${shellArg(url)} ` +
    `|| git remote add origin ${shellArg(url)})`;
  const r = await repeatableGuestExec(ref, setRemote);
  if (r.exitCode !== 0) throw new Error(`git remote setup failed: ${redactLog(r.stderr)}`);
}

/** Clone an external repo into the guest workdir (the "git only" create mode).
 *  Goes out through the supervisor proxy like everything else — the VM has no
 *  other route — so the proxy env is sourced here and the caller holds the
 *  provisioning window open (nobody is there to approve the clone). Clones to a
 *  temp dir then copies in, so it works even when workdir is a sized volume
 *  with a lost+found.
 *  Returns the cloned default branch + its HEAD (the project's base). */
async function cloneIntoWorkdir(ref: string, url: string, name: string, projectId: string): Promise<{ base: string; branch: string }> {
  const wd = config.guestWorkdir;
  logLine(projectId, "clone", `git clone ${redactRemoteUrl(url)}`);
  const script =
    `set -e; ` +
    `[ -f ${config.guestNetEnvFile} ] && . ${config.guestNetEnvFile}; ` +
    `tmp=$(mktemp -d); ` +
    `GIT_TERMINAL_PROMPT=0 git clone --quiet ${shellArg(url)} "$tmp/repo"; ` +
    `mkdir -p ${wd}; ` +
    `cp -a "$tmp/repo/." ${wd}/; ` +
    `rm -rf "$tmp"; ` +
    `cd ${wd}; ` +
    `git config user.name "sadbox project ${name}"; ` +
    `git config user.email "project@sadbox.local"; ` +
    `defbr=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || git symbolic-ref --short HEAD 2>/dev/null || echo ""); ` +
    `base=$(git rev-parse -q --verify HEAD || true); ` +
    `git checkout -q -b ${branchFor(name)}; ` +
    `echo "defbr=$defbr"; echo "base=$base"`;
  const r = await driver.exec(ref, ["sh", "-c", script], { timeoutMs: LONG_TASK_MS }).catch((e) => {
    logLine(projectId, "clone.error", String(e));
    throw e;
  });
  if (r.exitCode !== 0) {
    const out = (r.stderr || r.stdout || "").trim();
    logLine(projectId, "clone.error", `git clone exited ${r.exitCode}`);
    logOutput(projectId, "clone.error", out || "(no output)");
    logLine(projectId, "clone.error", "If the egress proxy blocked the host, approve it under Network → Activity, then Rebuild.");
    throw new Error(`git clone failed (exit ${r.exitCode}): ${redactLog(out).slice(-2000) || "no output"}`);
  }
  if (r.stderr.trim()) logOutput(projectId, "clone", r.stderr);
  const info = kv(r.stdout);
  logLine(projectId, "clone", `cloned ${info.defbr || "HEAD"} at ${(info.base || "").slice(0, 12)}`);
  return { base: info.base || "", branch: info.defbr || "HEAD" };
}

/** Source-hooks for the secrets + proxy env files, for .bashrc (interactive
 *  tmux shells) and .profile (login shells). Absolute paths: this runs as
 *  root, where `~` would be root's home. */
function shellHookScript(): string {
  const h = config.guestHome;
  return `for f in ${h}/.bashrc ${h}/.profile; do ` +
    `grep -q sadbox/env $f 2>/dev/null || printf 'set -a; [ -f ${h}/.sadbox/env ] && . ${h}/.sadbox/env; set +a\\n' >> $f; ` +
    `grep -q sadbox/net.env $f 2>/dev/null || printf '[ -f ${h}/.sadbox/net.env ] && . ${h}/.sadbox/net.env\\n' >> $f; ` +
    `done; chown ${config.guestUser}:${config.guestUser} ${h}/.bashrc ${h}/.profile 2>/dev/null; true`;
}

/** What a fresh VM needs before anything else: the workdir and mounted history
 *  folders owned by the agent user, the SQLite history links, the shell hooks
 *  and git's identity. One root script and one agent script instead of a
 *  round trip each (S-03). */
async function prepareGuest(ref: string, p: ProjectRow, opts: { chownWorkdir: boolean; shared: boolean }): Promise<void> {
  const root = [
    // a fresh image (or a sized volume) may not have the workdir yet; make it
    // before handing it to the agent user
    opts.chownWorkdir ? `mkdir -p ${config.guestWorkdir} && chown ${config.guestUser}:${config.guestUser} ${config.guestWorkdir}` : "",
    opts.shared ? historyOwnScript() : "",
    opts.shared ? historyLinkScript() : "",
  ].filter(Boolean).join("; ");
  if (root) {
    const r = await driver.exec(ref, ["sh", "-c", root], { user: "root" });
    if (r.exitCode !== 0) throw new Error(`could not prepare the VM's folders: ${r.stderr.trim()}`);
  }
  const user = [
    `mkdir -p ${config.guestWorkdir} ${config.guestHome}/.sadbox`,
    shellHookScript(),
    `git config --global user.name ${shellArg(`sadbox project ${p.name}`)}`,
    `git config --global user.email "project@sadbox.local"`,
  ].join("; ");
  const u = await driver.exec(ref, ["sh", "-c", user]);
  if (u.exitCode !== 0) throw new Error(`guest setup failed: ${u.stderr.trim() || `exit ${u.exitCode}`}`);
}

/** Boot and seed the VM for an existing project row, then start tmux. Shared by
 *  create and rebuild: copies in the local folder (or clones the remote),
 *  records the base commit, installs shell hooks + proxy, configures git, apps,
 *  and (re)injects the project's assigned secrets. Idempotent enough to run on a
 *  freshly-destroyed ref, so rebuild is just destroy + provisionVM. */
async function provisionVM(p: ProjectRow, opts: { assignSecretIds?: string[] } = {}) {
  const ref = refFor(p.name);
  const empty = isEmptyProject(p);
  const cloneMode = !p.source_path && !empty; // no local folder → clone the git remote
  const s = getSettings();          // default resource allocation
  // No network interface at all: the VM cannot reach the internet, this
  // machine, the LAN or other VMs — whatever it runs, as whichever user. Its one
  // way out is this project's own socket to the egress proxy.
  const isolated = config.network === "none";
  forgetGuestTools(ref); // a new VM under this name has a fresh filesystem
  forgetGuestBridge(ref); // …and no relay process from the old one
  const memoryMB = p.memory_mb ?? s.defaultMemoryMB; // the project's own, once it has one
  const cpus = p.cpus ?? s.defaultCpus;              // …and its own vCPUs
  db.query("UPDATE projects SET memory_mb = ?, cpus = ? WHERE id = ?").run(memoryMB, cpus, p.id);
  // a new VM starts on its own branch (an empty one on none: its workdir is no repository)
  if (empty) db.query("UPDATE projects SET branch = NULL WHERE id = ?").run(p.id);
  else noteBranch(p.id, branchFor(p.name));
  // the agents' history for this project id, kept on the host — one store per
  // project, never shared with another VM. Where the backend can share folders
  // into VMs it is mounted; otherwise it stays on the VM's disk and is copied
  // out before the VM goes (rescueHistory).
  const shared = driver.capabilities.sharedMount;
  const mounts = shared ? prepareHistory(p) : [];
  try {
    await driver.create(ref, p.image, {
      cpus, memoryMB, diskGB: s.defaultDiskGB, network: config.network,
      socket: isolated ? { host: openProjectSocket(p.id), guest: config.guestCarrierSocket } : undefined,
      mounts,
    });
  } catch (e) {
    logLine(p.id, "vm.error", String(e));
    throw e;
  }
  logEvent(p.id, "vm.ready", "VM booted");
  db.query("UPDATE projects SET history_mounted = ? WHERE id = ?").run(shared ? 1 : 0, p.id);

  // one root + one agent script: workdir/history ownership, history links,
  // shell hooks and git identity (S-03)
  await prepareGuest(ref, p, { chownWorkdir: !!s.defaultDiskGB, shared });

  // Trust the proxy CA + point the guest's tools at the proxy — before anything
  // below needs the network. For a network-less VM the proxy is the only way
  // out, so one that cannot be wired to it is a failed create. (On the
  // unenforced NAT network it stays best-effort.)
  try {
    await installGuestProxy(ref, p);
    logEvent(p.id, "proxy.configure", isolated ? "CA installed, egress only via supervisor" : "CA installed, egress routed via supervisor (not enforced)");
  } catch (e) {
    logEvent(p.id, "proxy.configure.error", String(e));
    logLine(p.id, "proxy.error", String(e));
    if (isolated) throw new Error(`could not connect the VM to the egress proxy: ${e instanceof Error ? e.message : e}`);
  }

  // vault access (create only), and the env file with its placeholders — before
  // git runs, since the credential helper asks the proxy for the git token's
  // placeholder. A token stored the old way moves to the vault first.
  if (opts.assignSecretIds?.length) setProjectItems(p.id, opts.assignSecretIds);
  await migrateGitToken(p, { fresh: true });
  try { await injectVault(p.id); }
  catch (e) { logLine(p.id, "vault.error", String(e)); throw e; }

  if (empty) {
    // nothing to seed: the workdir is where repositories get cloned (the git
    // identity and the folder came from prepareGuest)
    db.query("UPDATE projects SET base_sha = NULL, last_synced_sha = NULL, source_branch = NULL WHERE id = ?").run(p.id);
  } else if (cloneMode) {
    if (!p.git_remote) throw new Error("no git remote to clone from");
    // clone straight into the workdir (a private repo signs in through the vault)
    const remote = p.git_remote;
    const info = await duringSetup(p.id, () => cloneIntoWorkdir(ref, remote, p.name, p.id));
    // an empty remote has no commit to start from: the workdir is a repository
    // with an unborn branch, and the first push makes it real
    db.query("UPDATE projects SET base_sha = ?, last_synced_sha = ?, source_branch = ? WHERE id = ?")
      .run(info.base || null, info.base || null, info.branch, p.id);
  } else {
    let loggedAt = 0;
    const src = await tarSource(p.source_path, (sent) => {
      // a big copy gets a line every 64 MiB, not one per chunk
      if (sent - loggedAt >= 64 * 1024 * 1024) {
        loggedAt = sent;
        logLine(p.id, "copy", `${mb(sent)} copied${src.bytes ? ` of about ${mb(src.bytes)}` : ""}`);
      }
    });
    const { trackedEnv, plain } = src;
    // a repository with a commit: its HEAD is the project's base and its branch
    // the starting one. A plain folder gets a fresh commit after the copy below.
    if (!plain) {
      // re-read the local repo's current HEAD so a rebuild picks up new work
      const branch = await hostGit(p.source_path, ["branch", "--show-current"]);
      const head = await hostGit(p.source_path, ["rev-parse", "HEAD"]);
      if (head.code !== 0) throw new Error(`source folder is not a git repository with a commit: ${p.source_path}`);
      db.query("UPDATE projects SET base_sha = ?, last_synced_sha = ?, source_branch = ? WHERE id = ?")
        .run(head.out, head.out, branch.out || "HEAD", p.id);
    }
    let cp;
    try {
      cp = await driver.execWithStdin(
        ref,
        `mkdir -p ${config.guestWorkdir} && tar -xf - -C ${config.guestWorkdir}`,
        src.stream, // streamed as tar produces it: no whole-archive buffer (S-02)
        { timeoutMs: LONG_TASK_MS },
      );
    } catch (e) {
      src.cancel();
      await src.done.catch(() => {});
      throw e;
    }
    if (cp.exitCode !== 0) {
      src.cancel(); // the guest stopped reading; do not leave tar writing
      await src.done.catch(() => {});
      logLine(p.id, "copy.error", `copy-in exited ${cp.exitCode}`);
      logOutput(p.id, "copy.error", cp.stderr || "(no output)");
      throw new Error(`copy-in failed: ${cp.stderr}`);
    }
    const tarCode = await src.done.catch(() => -1);
    if (tarCode !== 0) {
      logLine(p.id, "copy.error", `tar exited ${tarCode} on the source folder`);
      throw new Error(`tar failed on source folder (exit ${tarCode})`);
    }
    await markEnvFilesSkipped(ref, trackedEnv);
    if (plain) {
      let seeded: { base: string; branch: string };
      try { seeded = await commitPlainFolder(ref, p.name); }
      catch (e) { logLine(p.id, "git.error", String(e)); throw e; }
      db.query("UPDATE projects SET base_sha = ?, last_synced_sha = ?, source_branch = ? WHERE id = ?")
        .run(seeded.base, seeded.base, seeded.branch, p.id);
    } else {
      const setup = await driver.exec(ref, ["sh", "-c",
        `cd ${config.guestWorkdir} && ` +
        `git config user.name "sadbox project ${p.name}" && ` +
        `git config user.email "project@sadbox.local" && ` +
        `git checkout -q -b ${branchFor(p.name)}`,
      ]);
      if (setup.exitCode !== 0) {
        logLine(p.id, "git.error", `guest setup exited ${setup.exitCode}`);
        logOutput(p.id, "git.error", setup.stderr || "(no output)");
        throw new Error(`guest setup failed: ${setup.stderr}`);
      }
    }
  }
  logEvent(p.id, "workdir.ready", empty ? "empty workdir ready" : cloneMode ? "repository cloned" : "source copied in");

  // external git remote — local mode only; clone mode already has origin (from the clone)
  if (!cloneMode && !empty) {
    try { await configureGitRemote(ref, p); }
    catch (e) { logLine(p.id, "git.error", String(e)); throw e; }
  }

  // The agents come from the base image (images/base installs the latest at
  // build time). They are deliberately not updated here: an updater needs
  // network approval while nobody is watching, and a slow registry would hold
  // the project in `creating`. Run `sadbox setup` to rebuild the image with
  // newer releases.

  // extra apt packages and the optional apps chosen at create: one apt update
  // and at most two installs, in the provisioning window (S-03)
  const extras = (JSON.parse(p.apps || "[]") as string[])
    .map((a) => a.replace(/[^a-zA-Z0-9._+-]/g, "")).filter(Boolean);
  const optional = storedAppIds(p.optional_apps).map(optionalApp);
  await provisionApps(p.id, ref, optional, extras, (type, detail) => logEvent(p.id, type, detail));

  // the agents' logins sadbox keeps (Claude's as placeholders)
  await applyLoginsQuietly(p);
  // user-level preferences (model, theme, colours) shared across VMs
  await applyAgentSettingsQuietly(p);

  // tmux starts last so its shells are born with the secrets + proxy env in place
  const tmux = await repeatableGuestExec(ref,
    `tmux has-session -t ${config.tmuxSession} 2>/dev/null || ` +
    `tmux new-session -d -s ${config.tmuxSession} -c ${config.guestWorkdir}`);
  if (tmux.exitCode !== 0) {
    logLine(p.id, "terminal.error", `tmux exited ${tmux.exitCode}`);
    logOutput(p.id, "terminal.error", tmux.stderr || "(no output)");
    throw new Error(`tmux start failed: ${tmux.stderr}`);
  }
  logEvent(p.id, "terminal.ready", `tmux session ${config.tmuxSession} started`);
  void warmGuestBridge(ref); // A-02: ready for the first forward, route or link
}

export async function createProject(opts: {
  name: string;
  sourcePath?: string;    // omit to create from a git remote (clone-in-VM mode)
  empty?: boolean;        // neither: an empty workdir, to clone into from the terminal
  apps?: string[];
  optionalApps?: string[]; // catalog ids (core/apps.ts) to install in the VM
  secretIds?: string[];
  git?: GitSetup;
}): Promise<ProjectRow> {
  const name = opts.name.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  if (!name) throw new Error("invalid project name");
  const empty = opts.empty === true;
  const sourcePath = opts.sourcePath ? normalizeHostPath(opts.sourcePath) : undefined;
  const optionalApps = normalizeAppIds(opts.optionalApps ?? []);
  const cloneMode = !sourcePath && !empty; // no local folder → clone the git remote in the VM
  if (empty && (sourcePath || opts.git?.remote)) {
    throw new Error("an empty project has no local folder or git remote — clone repositories from its terminal");
  }
  if (opts.git?.remote && !/^https?:\/\//.test(opts.git.remote)) {
    throw new Error("git remote must be an http(s) URL");
  }
  if (empty) {
    // nothing to check: the VM starts with an empty workdir
  } else if (cloneMode) {
    if (!opts.git?.remote) throw new Error("provide a local folder or a git repository URL");
  } else {
    if (!existsSync(sourcePath!)) throw new Error(`source folder not found: ${sourcePath}`);
    if (!statSync(sourcePath!).isDirectory()) throw new Error(`not a folder: ${sourcePath}`);
    // A git repository's history comes along; any other folder (plain, or a
    // repository with no commit yet) is copied as files and committed in the VM.
  }

  // The name is unique among live projects (db.ts). A row left in error by a
  // create that never finished is that same attempt waiting to be retried:
  // reuse its row — and keep its id, so the project's network rules and
  // approvals survive — instead of failing on the unique name. Anything else
  // is a real clash, said in words rather than as a UNIQUE constraint.
  const retryOf = projectNamed(name);
  if (retryOf && (retryOf.state !== "error" || !lastAttemptFailedCreate(retryOf.id))) {
    throw new Error(retryOf.state === "creating"
      ? `a project named "${name}" is still being created`
      : retryOf.state === "error"
        ? `a project named "${name}" exists and is in error — open it and use Rebuild, or Destroy it first`
        : `a project named "${name}" already exists`);
  }

  const id = retryOf?.id ?? crypto.randomUUID().slice(0, 8);
  const opToken = claimProject(id);
  try {
  const notes: string[] = []; // logged once the project's row exists
  const image = await resolveImage((m) => notes.push(m));
  const gitRemote = opts.git?.remote ?? null;
  // the remote's token becomes a proxy vault item the project is given (core/gittoken.ts)
  const token = opts.git?.token?.trim();
  const secretIds = [...new Set(opts.secretIds ?? [])];
  if (gitRemote && token) {
    const tokenItem = gitTokenForCreate(gitRemote, token, secretIds, name);
    if (!secretIds.includes(tokenItem)) secretIds.push(tokenItem);
  }
  const source = sourcePath && !empty ? sourcePath : "";
  const appList = JSON.stringify(opts.apps ?? []);
  const optional = JSON.stringify(optionalApps);
  if (retryOf) {
    db.query(
      `UPDATE projects SET image = ?, state = 'creating', source_path = ?, source_branch = NULL,
         base_sha = NULL, last_synced_sha = NULL, apps = ?, optional_apps = ?, git_remote = ?,
         git_token_enc = NULL, sync_path = NULL, branch = NULL, memory_mb = NULL, cpus = NULL,
         net_cutoff = 0, history_mounted = 0, empty = ?, error = NULL,
         created_at = datetime('now')
       WHERE id = ?`,
    ).run(image, source, appList, optional, gitRemote, empty ? 1 : 0, id);
  } else {
    // base_sha/source_branch recorded by provisionVM once the workdir is seeded
    try {
      db.query(
        `INSERT INTO projects (id, name, image, state, source_path, source_branch, base_sha, last_synced_sha, apps, optional_apps, git_remote, git_token_enc, empty)
         VALUES (?, ?, ?, 'creating', ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
      ).run(id, name, image, source, appList, optional, gitRemote, null, empty ? 1 : 0);
    } catch (e) {
      // two creates racing for a new name: the loser says so, not the SQL
      if (String(e).includes("UNIQUE constraint failed: projects.name")) {
        throw new Error(`a project named "${name}" already exists`);
      }
      throw e;
    }
  }
  for (const n of notes) logEvent(id, "image", n);
  // a new project starts its own history store (keyed by its id): nothing an
  // earlier project of the same name left behind is mounted into it
  logEvent(id, "create.start", redactLog(empty ? `${name}, empty workdir` : cloneMode ? `${name} cloning ${gitRemote ? redactRemoteUrl(gitRemote) : ""}` : `${name} from ${sourcePath}`));

  try {
    if (retryOf) {
      // start from a clean VM: whatever the failed attempt left goes, and the
      // vault access is exactly what this create asked for
      await driver.destroy(refFor(name));
      forgetVm(refFor(name));
      forgetWorkspace(id); // the failed attempt's terminal layout is not this VM's
      // the failed VM is gone: a pre-v0.9 name-keyed store can move to this id
      const adopted = adoptHistory(getProject(id)!);
      if (adopted.moved) logEvent(id, "history.adopt", "agent history moved to this project's id store");
      else if (adopted.reason) logEvent(id, "history.adopt", adopted.reason);
      clearProjectApprovals(id, "retrying the create");
      clearProjectFeed(id);
      closeProjectSocket(id);
      await rm(join(config.dataDir, "sync", `${id}.git`), { recursive: true, force: true });
      setProjectItems(id, secretIds);
    }
    await provisionVM(getProject(id)!, { assignSecretIds: secretIds });
    db.query("UPDATE projects SET state = 'running' WHERE id = ?").run(id);
    publishState(id, "running");
    forgetVm(refFor(name));
    noteConnectionOk(id, refFor(name));
    logEvent(id, "create.done");
  } catch (e) {
    const message = redactLog(String(e));
    db.query("UPDATE projects SET state = 'error', error = ? WHERE id = ?").run(message, id);
    publishState(id, "error", message);
    logEvent(id, "create.error", message);
    logLine(id, "create.error", message);
    throw new Error(message);
  }
  return getProject(id)!;
  } finally { releaseProject(id, opToken); }
}

// The detail probe: cheap readings (CPU/memory/disk, tmux) plus the expensive
// ones (a whole-workdir `du`, `git status`). It is cached by core/probecache.ts
// and refreshed behind the request, so neither a busy VM nor a big repository
// holds up the page.
const GUEST_PROBE = [
  'echo "nproc=$(nproc)"',
  "free -b 2>/dev/null | awk '/Mem:/{print \"mem_total=\"$2; print \"mem_used=\"$3}'",
  // df on the workdir mount reflects the sized volume (the disk allocation)
  `df -B1 ${config.guestWorkdir} 2>/dev/null | tail -1 | awk '{print "disk_total="$2; print "disk_used="$3}'`,
  'echo "tmux_sessions=$(tmux list-sessions 2>/dev/null | wc -l | tr -d \\ )"',
  'echo "tmux_windows=$(tmux list-windows -t main 2>/dev/null | wc -l | tr -d \\ )"',
  'echo "tmux_clients=$(tmux list-clients -t main 2>/dev/null | wc -l | tr -d \\ )"',
  'echo "uptime=$(cut -d. -f1 /proc/uptime)"',
  `cd ${config.guestWorkdir} 2>/dev/null && echo "git_branch=$(git branch --show-current 2>/dev/null)"`,
  // the workdir's own repository and the origin it carries. An empty project
  // gets one later (or clones repositories into the workdir), so what a create
  // recorded is not the last word — the VM is (see remoteAdoption).
  `cd ${config.guestWorkdir} 2>/dev/null && if [ "$(git rev-parse --show-toplevel 2>/dev/null)" = "$(pwd -P)" ]; then ` +
  `printf 'git_root_repo=1\\n'; printf 'git_origin=%s\\n' "$(git remote get-url origin 2>/dev/null)"; fi`,
  // repositories cloned into a workdir that is not one itself (an empty
  // project's usual shape): dir, branch and origin each, for the page to show
  `cd ${config.guestWorkdir} 2>/dev/null && { out=""; for g in */.git */*/.git */*/*/.git; do ` +
  `[ -e "$g" ] || continue; d=\${g%/.git}; ` +
  `out="$out|$d\t$(git -C "$d" branch --show-current 2>/dev/null)\t$(git -C "$d" remote get-url origin 2>/dev/null)"; ` +
  `done; [ -n "$out" ] && printf 'git_repos=%s\\n' "\${out#|}"; }`,
  `echo "workdir_bytes=$(du -sb ${config.guestWorkdir} 2>/dev/null | cut -f1)"`,
  `cd ${config.guestWorkdir} 2>/dev/null && echo "git_dirty=$(git status --porcelain 2>/dev/null | wc -l | tr -d \\ )"`,
  optionalAppProbe(),
  "true", // a missing optional app must not make the whole probe look like a dead VM
].join("; ");
const GUEST_PROBE_TIMEOUT_MS = 60_000; // the slow half can take this long on a big repo

/** Full detail view for one project: DB record + live VM state, resource
 *  usage (incl. CPU %), and the cached in-guest probe. Requests for the same
 *  project that overlap share one round of queries. `refresh` skips the probe
 *  cache (the page's refresh button). */
export function projectDetails(id: string, opts: { refresh?: boolean } = {}) {
  let pending = detailsInFlight.get(id);
  if (!pending || opts.refresh) {
    pending = loadDetails(id, opts).finally(() => detailsInFlight.delete(id));
    detailsInFlight.set(id, pending);
  }
  return pending;
}
const detailsInFlight = new Map<string, ReturnType<typeof loadDetails>>();

/** Did the guest not answer at all? A shell command that ran and returned
 *  nonzero is not unresponsive — the probe's last command may simply have
 *  found nothing (e.g. an optional app that is not installed). */
export function guestUnreachable(r: { exitCode: number; stderr?: string } | null): boolean {
  if (r == null || r.exitCode === 124 || r.exitCode === 255) return true;
  // the container CLI answers nonzero when its service is down; that is not a
  // shell command failing inside a healthy VM
  return /XPC connection error|container system start|apiserver is not running/i.test(r.stderr ?? "");
}

/** Workdir disk usage, shared for a few seconds: the page polls every 1.5 s and
 *  one `df` per poll is pointless. `stats` still samples CPU/memory each time
 *  (with its own floor). */
const dfCache = new Map<string, { at: number; total: number | null; used: number | null }>();
async function workdirDf(ref: string): Promise<{ total: number | null; used: number | null }> {
  const hit = dfCache.get(ref);
  if (hit && Date.now() - hit.at < 5_000) return hit;
  let total: number | null = null, used: number | null = null;
  const df = await driver.exec(ref, ["sh", "-c",
    `df -B1 ${config.guestWorkdir} 2>/dev/null | tail -1 | awk '{print $2" "$3}'`,
  ], { timeoutMs: 2_500 }).catch(() => null);
  if (df?.exitCode === 0) {
    const [t, u] = df.stdout.trim().split(/\s+/).map(Number);
    if (Number.isFinite(t) && Number.isFinite(u)) { total = t; used = u; }
  }
  const fresh = { at: Date.now(), total, used };
  dfCache.set(ref, fresh);
  return fresh;
}

/** A small, frequently polled snapshot for the detail page's live usage
 *  graph: CPU, memory and disk, without the heavier guest probe. */
export async function projectResources(id: string) {
  const p = getProject(id);
  if (!p) throw new Error("project not found");
  const ref = refFor(p.name);
  const info = await inspectCached(ref).catch(() => null);
  const running = info?.state === "running";
  const state = settle(p, info);
  const memoryLimitBytes = p.memory_mb ? p.memory_mb * 1024 * 1024 : info?.memoryLimitBytes ?? null;
  if (!running) {
    return {
      running: false, state, cpus: info?.cpus ?? p.cpus ?? null, cpuPercent: null, numProcesses: null,
      memoryUsageBytes: null, memoryLimitBytes, diskUsedBytes: null, diskTotalBytes: null, pending: false,
      connection: connectionStatus(p.id, ref, false),
    };
  }
  const live = await liveStats(ref, info?.cpus, 0);
  if (live.stats) noteConnectionOk(p.id, ref);
  else if (!live.pending) {
    // stats could not read the VM: verify whether it is still reachable so the
    // UI shows a lost connection instead of an empty graph on a "running" VM
    await checkConnection(p.id, ref, { timeoutMs: 3_000, minIntervalMs: 3_000 });
  }
  const connection = connectionStatus(p.id, ref, true);
  // the detail probe already reads the workdir's filesystem; use that while it
  // is fresh instead of another `df` (Q-03)
  const probed = peekGuestProbe(ref);
  const probedAt = probeAgeMsOf(ref);
  const probedTotal = Number(probed.disk_total), probedUsed = Number(probed.disk_used);
  const df = Number.isFinite(probedTotal) && Number.isFinite(probedUsed) && probedAt != null && probedAt < config.probeTtlMs
    ? { total: probedTotal, used: probedUsed }
    : await workdirDf(ref);
  const diskUsedBytes = df.used, diskTotalBytes = df.total;
  const memoryUsed = live.stats?.memoryUsageBytes ?? null;
  const memoryLimit = live.stats?.memoryLimitBytes ?? memoryLimitBytes;
  const netRx = live.stats?.networkRxBytes ?? null;
  const netTx = live.stats?.networkTxBytes ?? null;
  recordResourceSample(p.id, {
    ts: Date.now(), cpu: live.cpuPercent, memUsed: memoryUsed, memLimit: memoryLimit,
    diskUsed: diskUsedBytes, diskTotal: diskTotalBytes, netRx, netTx,
  });
  return {
    running: true, state, cpus: info?.cpus ?? p.cpus ?? null,
    cpuPercent: live.cpuPercent,
    numProcesses: live.stats?.numProcesses ?? null,
    memoryUsageBytes: memoryUsed,
    memoryLimitBytes: memoryLimit,
    diskUsedBytes, diskTotalBytes,
    networkRxBytes: netRx,
    networkTxBytes: netTx,
    pending: live.pending,
    connection,
    unresponsive: connection.state === "disconnected",
  };
}

/** Historical samples for one of the graph's ranges (3m/15m/1h/12h). */
export function projectResourceHistory(id: string, range: string) {
  const p = getProject(id);
  if (!p) throw new Error("project not found");
  const key = range in RESOURCE_RANGE_MS ? range : "3m";
  return { range: key, samples: resourceSamples(id, RESOURCE_RANGE_MS[key]) };
}

let resourceSamplerStarted = false;
/** Sample every running VM about every 30 s so the 15m/1h/12h graphs have
 *  history even when no detail page is open. Jittered, a few at a time, and a
 *  VM sampled by an open detail page a moment ago is skipped (S-04). */
export function startResourceSampler(): void {
  if (resourceSamplerStarted) return;
  resourceSamplerStarted = true;
  const sampledAt = new Map<string, number>();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      const due = listProjects().filter((p) => p.state === "running" && now - (sampledAt.get(p.id) ?? 0) >= 20_000);
      let next = 0;
      const worker = async () => {
        for (;;) {
          const p = due[next++];
          if (!p) return;
          try { await projectResources(p.id); sampledAt.set(p.id, Date.now()); } catch {}
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, due.length) }, worker));
    } finally { busy = false; }
  };
  const schedule = (ms: number) => {
    setTimeout(() => { void tick().finally(() => schedule(30_000 * (0.8 + Math.random() * 0.4))); }, ms);
  };
  schedule(5_000); // after boot settles, not while it is still starting
}

async function loadDetails(id: string, opts: { refresh?: boolean } = {}) {
  let p = getProject(id);
  if (!p) throw new Error("project not found");
  const ref = refFor(p.name);
  if (opts.refresh) forgetToolchain(ref); // a refresh re-probes every tool

  const info = await inspectCached(ref).catch(() => null);
  const running = info?.state === "running";
  const state = settle(p, info);

  let cpuPercent: number | null = null;
  let stats: ProjectStats | null = null;
  let guest: Record<string, string> = {};
  let toolchain: ToolInfo[] | null = null;
  let partial = false; // some readings are still on their way — ask again shortly
  let probePending = false; // the cached probe is empty and one is being taken
  let probeIncomplete = false; // the probe was too slow, but the VM did answer a trivial command
  let unresponsive = false; // up as far as the runtime knows, but not answering
  let probeAgeMs: number | null = null;
  let probeStale = true;
  if (running) {
    // the cached probe answers at once (it refreshes behind the request); see
    // core/probecache.ts and vitals.ts for the other two
    const [probe, live, tc] = await Promise.all([
      guestProbeSnapshot(ref, GUEST_PROBE, {
        timeoutMs: GUEST_PROBE_TIMEOUT_MS, refresh: opts.refresh, firstWaitMs: 1_500,
      }),
      liveStats(ref, info?.cpus),
      liveToolchain(ref, opts.refresh ? 20_000 : undefined),
    ]);
    guest = probe.guest;
    probeAgeMs = probe.ageMs;
    probeStale = probe.stale;
    const healthBefore = connectionStatus(p.id, ref, true);
    if (probe.ok && (healthBefore.state === "unknown" || healthBefore.state === "connected")) {
      noteConnectionOk(p.id, ref);
    } else if (probe.ok && (healthBefore.state === "reconnecting" || healthBefore.state === "disconnected")) {
      // The cached probe can be older than a transient failure; one trivial
      // ping proves whether the connection is really back, so a recovered VM
      // does not stay marked disconnected waiting for the monitor's next tick.
      if (await driver.ping(ref, 5_000).catch(() => false)) noteConnectionOk(p.id, ref);
    }
    // A failed latest probe means the last attempt to read the VM did not
    // answer, even if older cached readings are still around. Ask something
    // trivial twice (and recover the guest agent where the driver can) before
    // calling a running VM unreachable.
    const probeFailed = probe.attempted && !probe.ok && !probe.pending;
    if (probeFailed) {
      let alive = false;
      for (let attempt = 0; attempt < 2 && !alive; attempt++) {
        if (attempt) await Bun.sleep(300);
        alive = await driver.ping(ref, 5_000).catch(() => false);
      }
      unresponsive = !alive;
      probeIncomplete = alive;
      if (alive) noteConnectionOk(p.id, ref);
      else noteConnectionFailure(p.id, ref);
    }
    const health = connectionStatus(p.id, ref, true);
    const connectionDown = health.state === "reconnecting" || health.state === "disconnected";
    // While the connection is down (or just recovering), cached tmux/git/tool
    // readings describe the VM before it dropped: do not show them as current.
    if (unresponsive || connectionDown) {
      guest = {};
      stats = null;
      cpuPercent = null;
      toolchain = null;
    } else {
      ({ stats, cpuPercent } = live);
      toolchain = tc.tools;
    }
    partial = live.pending || tc.pending || probe.pending || connectionDown;
    probePending = probe.pending;
  }

  // The VM is the source of truth for the workdir's origin: someone may have
  // added or changed it in the terminal. Record it on the project so the page,
  // the vault's token binding and a Rebuild follow it (remoteAdoption decides).
  // A reading taken before the last change made here describes the old workdir,
  // so it is not allowed to undo that change.
  const probedAt = probeAgeMs == null ? 0 : Date.now() - probeAgeMs;
  if (running && !unresponsive && !probePending && Object.keys(guest).length &&
      probedAt > (remoteChangedAt.get(id) ?? 0)) {
    const adopted = remoteAdoption(p, {
      workdirRepo: guest.git_root_repo === "1",
      origin: guest.git_origin || null,
    });
    if (adopted) {
      logEvent(p.id, "git.remote", `${p.git_remote ? `${redactRemoteUrl(p.git_remote)} → ` : ""}${adopted.git_remote ? redactRemoteUrl(adopted.git_remote) : "none"} (from the VM)`);
      db.query("UPDATE projects SET git_remote = ?, empty = ? WHERE id = ?").run(adopted.git_remote, adopted.empty, p.id);
      p = getProject(id)!;
    }
  }
  // whether the guest could be asked at all: an unknown workdir is not "not a
  // repository", it is a VM that is stopped
  const gitKnown = running && !unresponsive && !probePending && Object.keys(guest).length > 0;

  const num = (v: string | undefined) => (v ? Number(v) : null);
  const kept = listBackups(p.id); // checkpoints this machine holds
  return {
    id: p.id,
    name: p.name,
    state,
    image: p.image,
    source_path: p.source_path,
    source_path_display: displayHostPath(p.source_path),   // C:\... on WSL
    sync_path: p.sync_path,           // folder connected to a cloned project, if any
    sync_path_display: displayHostPath(p.sync_path ?? ""),
    sync_folder: syncFolderOf(p),     // where Sync back delivers ('' = nowhere yet)
    sync_folder_display: displayHostPath(syncFolderOf(p)),
    source_kind: sourceKindOf(p),     // folder · clone · workdir · empty
    empty: isEmptyProject(p),         // no folder, no remote: repositories are cloned in the terminal
    source_branch: p.source_branch,
    workdir: config.guestWorkdir,
    backups: kept.slice(0, 3),        // what a rebuild or destroy left behind
    checkpoints: kept,                // full timeline (label, trigger, pin)
    backup_count: kept.length,
    backup_dir: backupsFor(p.id),   // where they are kept on this machine
    branch: (guest.git_branch && noteBranch(p.id, guest.git_branch)) || getProject(p.id)?.branch || (isEmptyProject(p) ? null : branchFor(p.name)), // what is checked out now
    base_sha: p.base_sha,
    last_synced_sha: p.last_synced_sha,
    apps: JSON.parse(p.apps),
    optional_apps: optionalAppsFromGuest(guest, running && !unresponsive && !probeIncomplete ? null : storedAppIds(p.optional_apps)), // catalog apps + what this VM has
    ...remoteFields(p.git_remote),
    has_git_token: hasGitToken(p),
    net_cutoff: p.net_cutoff === 1,
    ws_egress_until: p.ws_egress_until ?? null,
    ws_available: wsEgressEnabled(),
    cpus: p.cpus,                       // what the project is set to (the running VM may still report the old count)
    error: p.error,
    created_at: p.created_at,
    last_used_at: p.last_used_at,
    partial,
    unresponsive,
    connection: connectionStatus(p.id, ref, running),
    probeAgeMs,
    probeStale,
    live: info,
    resources: {
      cpus: info?.cpus ?? p.cpus ?? null,
      cpuPercent,
      memoryUsageBytes: stats?.memoryUsageBytes ?? null,
      // the runtime's own record (info) lags behind a memory change made here
      memoryLimitBytes: stats?.memoryLimitBytes ?? (p.memory_mb ? p.memory_mb * MB : info?.memoryLimitBytes) ?? null,
      memoryMB: p.memory_mb ?? (info?.memoryLimitBytes ? Math.round(info.memoryLimitBytes / MB) : null),
      numProcesses: stats?.numProcesses ?? null,
      networkRxBytes: stats?.networkRxBytes ?? null,
      networkTxBytes: stats?.networkTxBytes ?? null,
      diskTotalBytes: num(guest.disk_total),
      diskUsedBytes: num(guest.disk_used),
      workdirBytes: num(guest.workdir_bytes),
      uptimeSec: num(guest.uptime),
    },
    toolchain, // installed agents/tools + versions probed from this VM (null if not running)
    tmux: {
      sessions: num(guest.tmux_sessions),
      windows: num(guest.tmux_windows),
      clients: num(guest.tmux_clients), // attached terminal viewers
    },
    git: {
      dirty: num(guest.git_dirty),
      currentBranch: guest.git_branch || null,
      // the workdir's own repository: null when the VM is not running (unknown)
      repo: gitKnown ? guest.git_root_repo === "1" : null,
      origin: gitKnown && guest.git_root_repo === "1" && guest.git_origin ? redactRemoteUrl(guest.git_origin) : null,
      // repositories cloned into a workdir that is not one itself
      repos: gitKnown ? reposFromProbe(guest) : [],
    },
  };
}

/** Connect a local folder to a project that was created from a git URL, so its
 *  work can be synced back there (`path: null` disconnects). The folder must be
 *  a git repository; it does not have to be a clone of the same remote, though
 *  a sync is only a few commits when it is. Nothing in the folder is touched
 *  here — or by a sync, which only adds a ref. A Rebuild still re-clones the
 *  remote: this is where work goes, not where the VM comes from. */
export async function connectSyncFolder(id: string, path: string | null) {
  const p = getProject(id);
  if (!p || p.state === "destroyed") throw new Error("project not found");
  if (p.source_path) throw new Error("this project was created from a local folder and already syncs there");
  if (path == null || !String(path).trim()) {
    db.query("UPDATE projects SET sync_path = NULL WHERE id = ?").run(id);
    await rm(join(config.dataDir, "sync", `${id}.git`), { recursive: true, force: true });
    logEvent(id, "sync.disconnect", p.sync_path ?? "");
    return { sync_path: null, hasBase: null, isGitRepo: null };
  }
  // An empty project is empty only until someone works in it: a workdir that is
  // a repository itself is the project, and its work can go into a folder like
  // any other. Before that there is nothing git can record. Repositories
  // cloned into a workdir that is not one stay their own projects.
  if (isEmptyProject(p)) {
    const ref = refFor(p.name);
    if ((await driver.inspect(ref)).state !== "running") throw new Error("start the VM first — a folder receives its workdir's files");
    if (!(await workdirRepo(ref)).repo) {
      throw new Error("this VM's workdir is not a git repository yet — make it one on the project page, then connect a folder");
    }
  }
  const given = normalizeHostPath(String(path));
  if (!existsSync(given)) throw new Error(`folder not found: ${given}`);
  if (!statSync(given).isDirectory()) throw new Error(`not a folder: ${given}`);
  // inside a git repository the repository is what gets connected; any other
  // folder is connected as it is and simply receives the files
  const top = await hostGit(given, ["rev-parse", "--show-toplevel"]);
  const isRepo = top.code === 0;
  const repo = isRepo ? top.out : realpathSync(given);
  // does it already have the commit the VM started from? (true for a clone of
  // the same remote that is reasonably up to date; n/a for a plain folder)
  const hasBase = !isRepo ? null : p.base_sha != null &&
    (await hostGit(repo, ["cat-file", "-e", `${p.base_sha}^{commit}`])).code === 0;
  // history kept for a previous plain folder describes that folder's files
  await rm(join(config.dataDir, "sync", `${id}.git`), { recursive: true, force: true });
  // start over from the VM's base for this folder: it has received nothing yet
  db.query("UPDATE projects SET sync_path = ?, last_synced_sha = base_sha WHERE id = ?").run(repo, id);
  logEvent(id, "sync.connect", repo);
  return { sync_path: repo, hasBase, isGitRepo: isRepo };
}

/** Give a project an external git remote (origin) after it was created, or
 *  change it or its token. Without a new token the stored one is kept, for the
 *  same host. It is set in the VM's workdir now, so the VM must be running; a
 *  Rebuild sets it again — and for a project cloned from a URL, re-clones the
 *  new one. */
export async function setGitRemote(id: string, git: { remote?: string; token?: string }) {
  const p = getProject(id);
  if (!p || p.state === "destroyed") throw new Error("project not found");
  const remote = String(git.remote ?? "").trim();
  if (!/^https?:\/\//.test(remote)) throw new Error("git remote must be an http(s) URL");
  const ref = refFor(p.name);
  if ((await driver.inspect(ref)).state !== "running") throw new Error("start the VM first — the remote is set inside it");
  // a project created empty has no repository until one is cloned into it or
  // made there (initWorkdirRepo); the remote goes on the workdir's own one
  const wd = await workdirRepo(ref);
  if (!wd.repo) {
    throw new Error(isEmptyProject(p)
      ? "this VM's workdir is not a git repository yet — make it one on the project page (or run git init in its terminal), then set the remote"
      : "this VM's workdir is not a git repository — rebuild it, or clone into it from the terminal");
  }
  const token = git.token?.trim();
  await migrateGitToken(p); // a token stored the old way: to the vault, out of the VM
  await configureGitRemote(ref, { ...p, git_remote: remote });
  // without a new token, whatever the vault has for the new remote's host signs git in
  if (token) await setProjectGitToken(id, remote, token);
  // with an origin the project has a source a Rebuild can clone again
  db.query("UPDATE projects SET git_remote = ?, empty = 0 WHERE id = ?").run(remote, id);
  remoteChangedAt.set(id, Date.now());
  invalidateGuestProbe(ref);
  const b = await driver.exec(ref, ["sh", "-c", `cd ${config.guestWorkdir} && git branch --show-current`]).catch(() => null);
  if (b?.exitCode === 0 && b.stdout.trim()) noteBranch(id, b.stdout.trim());
  const after = getProject(id)!;
  logEvent(id, "git.remote", `${p.git_remote ? `${redactRemoteUrl(p.git_remote)} → ` : ""}${redactRemoteUrl(remote)}${token ? " (with token, kept in the vault)" : ""}`);
  return { ...remoteFields(remote), has_git_token: hasGitToken(after) };
}

/** Make the workdir a git repository, for a project that was created empty (or
 *  cloned repositories into it) and worked in before it had one: `git init` on
 *  `main`. Nothing is committed — the files become uncommitted changes to
 *  review and commit, in the Files tab or the terminal. Repositories already
 *  cloned inside stay repositories of their own; git does not track their
 *  contents from here. */
export async function initWorkdirRepo(id: string) {
  const p = getProject(id);
  if (!p || p.state === "destroyed") throw new Error("project not found");
  const ref = refFor(p.name);
  if ((await driver.inspect(ref)).state !== "running") throw new Error("start the VM first — its workdir is inside it");
  if ((await workdirRepo(ref)).repo) return { repo: true, created: false, branch: getProject(id)?.branch ?? null };
  const r = await driver.exec(ref, ["sh", "-c",
    `cd ${config.guestWorkdir} || exit 2; ` +
    `git init -q -b main || exit 3; ` +
    `echo "branch=$(git branch --show-current)"`,
  ], { timeoutMs: LONG_TASK_MS });
  if (r.exitCode !== 0) throw new Error(`could not make the workdir a repository: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
  const branch = /^branch=(\S+)$/m.exec(r.stdout)?.[1] || "main";
  noteBranch(id, branch);
  logEvent(id, "git.init", `workdir is now a repository on ${branch}`);
  remoteChangedAt.set(id, Date.now());
  invalidateGuestProbe(ref);
  return { repo: true, created: true, branch };
}

/** Install an optional app into a running VM, or remove it. The choice is
 *  recorded on the project, so a Rebuild installs the installed ones again.
 *  Network for apt goes through the proxy with the provisioning window open:
 *  the person clicked Install, so there is nobody to answer an approval. */
export async function setProjectApp(id: string, appId: unknown, install: boolean) {
  const initial = getProject(id);
  if (!initial || initial.state === "destroyed") throw new Error("project not found");
  const app = optionalApp(appId);
  if (initial.state === "creating") throw new Error("this project is still being created");
  const opToken = claimProject(id);
  try {
    const p = getProject(id);
    if (!p || p.state === "destroyed") throw new Error("project not found");
    if (p.state === "creating") throw new Error("this project is still being created");
    const ref = refFor(p.name);
    if ((await driver.inspect(ref)).state !== "running") throw new Error("start the VM first — apps are kept inside it");
    const ids = storedAppIds(p.optional_apps);
    if (!install) {
      logEvent(id, "app.remove", app.label);
      await removeAppFromGuest(ref, app);
      db.query("UPDATE projects SET optional_apps = ? WHERE id = ?")
        .run(JSON.stringify(ids.filter((x) => x !== app.id)), id);
      logEvent(id, "app.removed", app.label);
      invalidateGuestProbe(ref); // the probe reports installed apps
      return { id: app.id, installed: false, version: null };
    }
    logEvent(id, "app.install", `${app.label} — installing`);
    await duringSetup(id, () => installAppInGuest(ref, app));
    try {
      if (await startAppInGuest(ref, app)) logEvent(id, "app.service", `${app.label} daemon started`);
    } catch (e) {
      logEvent(id, "app.service.error", `${app.label}: ${e instanceof Error ? e.message : e}`);
    }
    const version = await guestAppVersion(ref, app);
    if (!ids.includes(app.id)) ids.push(app.id);
    db.query("UPDATE projects SET optional_apps = ? WHERE id = ?").run(JSON.stringify(ids), id);
    logEvent(id, "app.installed", `${app.label}${version ? ` ${version}` : ""}`);
    invalidateGuestProbe(ref); // the probe reports installed apps
    return { id: app.id, installed: true, version };
  } catch (e) {
    logEvent(id, "app.error", `${app.label}: ${e instanceof Error ? e.message : e}`);
    throw e;
  } finally {
    releaseProject(id, opToken);
  }
}

/** Upgrade an installed optional app to the newest version its Debian release
 *  has. Like an install this runs in the provisioning window, so apt can use
 *  the proxy without an approval appearing mid-way. A Rebuild keeps the choice;
 *  the version shown on the project page comes from the VM's next probe. */
export async function updateProjectApp(id: string, appId: unknown) {
  const initial = getProject(id);
  if (!initial || initial.state === "destroyed") throw new Error("project not found");
  const app = optionalApp(appId);
  if (initial.state === "creating") throw new Error("this project is still being created");
  if (!storedAppIds(initial.optional_apps).includes(app.id)) {
    throw new Error(`${app.label} is not installed in this VM — install it first`);
  }
  const opToken = claimProject(id);
  try {
    const p = getProject(id);
    if (!p || p.state === "destroyed") throw new Error("project not found");
    if (p.state === "creating") throw new Error("this project is still being created");
    if (!storedAppIds(p.optional_apps).includes(app.id)) {
      throw new Error(`${app.label} is not installed in this VM — install it first`);
    }
    const ref = refFor(p.name);
    if ((await driver.inspect(ref)).state !== "running") throw new Error("start the VM first — apps are updated inside it");
    logEvent(id, "app.update", `${app.label} — updating`);
    const r = await duringSetup(id, () => updateAppInGuest(ref, app));
    const what = r.previous && r.version && r.previous !== r.version
      ? `${r.previous} → ${r.version}`
      : r.version || "done";
    logEvent(id, "app.updated", `${app.label} ${what}${r.updated ? "" : " (already latest)"}`);
    invalidateGuestProbe(ref); // the probe reports installed apps and versions
    return { id: app.id, installed: true, version: r.version, previous: r.previous, updated: r.updated };
  } catch (e) {
    logEvent(id, "app.error", `${app.label}: ${e instanceof Error ? e.message : e}`);
    throw e;
  } finally {
    releaseProject(id, opToken);
  }
}

/** A VM created before history was mounted keeps its agents' history on its own
 *  disk: copy it into the project's store before the VM goes (research/13, A3).
 *  A stopped VM is booted for it. Throws if the history is there but could not
 *  be copied; a VM that is gone or will not boot is skipped (and logged). */
async function rescueHistory(p: ProjectRow): Promise<void> {
  if (p.history_mounted) return;
  const ref = refFor(p.name);
  const state = (await driver.inspect(ref)).state;
  if (state === "unknown") return; // no VM left to copy from
  let booted = false;
  if (state !== "running") {
    try { await driver.start(ref); booted = true; } catch (e) {
      logEvent(p.id, "history.copyout", `skipped — the VM would not start: ${e instanceof Error ? e.message : e}`);
      return;
    }
  }
  try {
    const n = await copyOutHistory(p, ref);
    logEvent(p.id, "history.copyout", n ? `${n} file(s) of agent history copied out of the VM, kept for ${p.name}` : "the VM had no agent history");
  } catch (e) {
    logEvent(p.id, "history.copyout.error", String(e));
    if (booted) await driver.stop(ref).catch(() => {});
    throw new Error(`could not copy the agent history out of the VM first: ${e instanceof Error ? e.message : e}`);
  }
}

/** Copy the VM's workdir to the host before it is replaced or removed, and
 *  refuse when that cannot be done unless the caller insists: for an empty
 *  project the VM holds the only copy of the work. */
async function keepWorkdir(p: ProjectRow, what: "rebuild" | "destroy", force?: boolean): Promise<void> {
  try {
    const b = await backupWorkdir({
      projectId: p.id, ref: refFor(p.name),
      trigger: what === "destroy" ? "before-destroy" : "before-rebuild",
    });
    if (b === null) logEvent(p.id, `${what}.backup`, "the workdir was empty — nothing to keep");
    if (b) logEvent(p.id, `${what}.backup`, `workdir kept at ${b.path}`);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    logEvent(p.id, `${what}.backup.error`, why);
    if (force) return;
    throw new Error(
      `could not copy the workdir to this machine first (${why}), so nothing was ${what === "destroy" ? "destroyed" : "rebuilt"}. ` +
      `Start the VM and try again — or ${what} anyway, which loses whatever is inside it.`,
    );
  }
}

export async function destroyProject(id: string, opts: { force?: boolean } = {}): Promise<void> {
  const p = getProject(id);
  if (!p) throw new Error("project not found");
  if (p.state === "destroyed") return; // already done: a repeated request is harmless
  const opToken = claimProject(id);
  try {
  logEvent(id, "destroy.start", `removing ${p.name}`);
  try {
    // best effort here: a destroy must always be possible
    await rescueHistory(p).catch(() => {});
    await captureAgentSettingsIfRunning(p); // last changes made in this VM
    await keepWorkdir(p, "destroy", opts.force);
    await driver.destroy(refFor(p.name));
    logEvent(id, "destroy.vm", "VM removed");
    forgetWorkspace(id); // the terminal layout was that VM's
    // the VM is gone, so a pre-v0.9 name-keyed store can move to this id: it
    // stays this project's history (listed under its name), never a new
    // project's, even one created with the same name
    const adopted = adoptHistory(p);
    if (adopted.moved) logEvent(id, "history.adopt", "agent history moved to this project's id store");
    else if (adopted.reason) logEvent(id, "history.adopt", adopted.reason);
    purgeProjectVault(id);   // its vault access and placeholders go; the items stay
    purgeProjectLogins(id);  // …and its login placeholders; the logins stay
    purgeProjectSettings(id); // …and its per-VM settings bookkeeping; shared settings stay
    purgeProjectNet(id);     // per-project net rules die with the VM too
    purgeProjectForwards(id); // …and so do its port forwards (frees the host ports)
    purgeProjectNamedRoutes(id); // …and its named routes (frees their names)
    purgeProjectLinks(id);    // …and its links, both ways
    await rm(join(config.dataDir, "sync", `${id}.git`), { recursive: true, force: true });
    closeProjectSocket(id);
    clearProjectApprovals(id);
    clearProjectFeed(id);
    forgetVm(refFor(p.name));
    logEvent(id, "destroy.cleanup", "vault access, rules, forwards, routes and links removed");
    db.query("UPDATE projects SET state = 'destroyed' WHERE id = ?").run(id);
    publishState(id, "destroyed");
    logEvent(id, "destroy");
  } catch (e) {
    logEvent(id, "destroy.error", String(e));
    throw e;
  }
  } finally {
    releaseProject(id, opToken);
  }
}

/** Redeploy a project: destroy its VM and recreate it from the same source
 *  (local folder re-copied, or git remote re-cloned) with the same settings. The
 *  project row, assigned secrets, and net rules are preserved — only the VM is
 *  rebuilt. A local-mode rebuild picks up the folder's current HEAD; a clone-mode
 *  rebuild re-clones the remote. The old VM's workdir is copied to this machine
 *  first (core/backups.ts), so unsynced work is recoverable rather than lost;
 *  without that copy the rebuild is refused unless forced. */
export async function rebuildProject(id: string, opts: { force?: boolean } = {}): Promise<ProjectRow> {
  const p = getProject(id);
  if (!p) throw new Error("project not found");
  if (p.state === "destroyed") throw new Error("project has been destroyed");
  const opToken = claimProject(id);
  try {
  const empty = isEmptyProject(p);
  const cloneMode = !p.source_path && !empty;
  if (empty) {
    // starts empty again: what was cloned into the old VM goes with it
  } else if (cloneMode) {
    if (!p.git_remote) throw new Error("this project has no source to rebuild from");
  } else if (!existsSync(p.source_path)) {
    throw new Error(`source folder no longer exists, cannot rebuild: ${p.source_path}`);
  }

  // Rebuild onto the CURRENT base image (not the stale image the project was
  // first created with), built afresh if its recipe has changed, so tools
  // added to the base after this project — e.g. nvm — land in the fresh VM.
  const image = await resolveImage((m) => logEvent(id, "image", m));
  await rescueHistory(p); // an older VM's agent history, before the VM goes
  await captureAgentSettingsIfRunning(p); // last changes made in this VM
  await keepWorkdir(p, "rebuild", opts.force); // …and the workdir, on this machine
  logEvent(id, "rebuild.start", redactLog(
    (empty ? "empty workdir" : cloneMode ? `re-clone ${p.git_remote ? redactRemoteUrl(p.git_remote) : ""}` : `re-copy ${p.source_path}`) +
    (image !== p.image ? ` · image ${p.image} → ${image}` : "")));
  db.query("UPDATE projects SET state = 'creating', error = NULL, image = ? WHERE id = ?").run(image, id);
  publishState(id, "creating");
  try {
    await driver.destroy(refFor(p.name)); // tear down the old VM; keep row + secrets + rules
    forgetVm(refFor(p.name));
    forgetWorkspace(id); // a rebuild starts a fresh terminal workspace
    // the VM that had a pre-v0.9 name-keyed store is gone: move that store to
    // this project's id before the fresh VM is created with id mounts
    const adopted = adoptHistory(getProject(id)!);
    if (adopted.moved) logEvent(id, "history.adopt", `agent history moved to this project's id store`);
    else if (adopted.reason) logEvent(id, "history.adopt", adopted.reason);
    clearProjectApprovals(id);
    clearProjectFeed(id);
    await provisionVM(getProject(id)!); // fresh row (current image) → secrets re-injected inside
    db.query("UPDATE projects SET state = 'running' WHERE id = ?").run(id);
    publishState(id, "running");
    noteConnectionOk(id, refFor(p.name));
    logEvent(id, "rebuild.done");
  } catch (e) {
    const message = redactLog(String(e));
    db.query("UPDATE projects SET state = 'error', error = ? WHERE id = ?").run(message, id);
    publishState(id, "error", message);
    logEvent(id, "rebuild.error", message);
    logLine(id, "rebuild.error", message);
    throw new Error(message);
  }
  return getProject(id)!;
  } finally { releaseProject(id, opToken); }
}

/** Merge live driver state into DB rows for the UI. Degrades to DB-only
 *  rows when the driver is unavailable (e.g. supervisor in a container). */
// ---- stop / start -----------------------------------------------------------
// A project's VM can be shut down and booted again without losing anything on
// its disk (the workdir, installed packages, agent logins); only what was
// running in it — tmux, the agents — ends. A VM also stops on its own account:
// the machine restarts, the container service is restarted, someone runs
// `container stop`. So the recorded state follows what the VM is actually doing.

/** A supervisor that stopped mid-create or mid-rebuild leaves its row in
 *  `creating`; nothing in this process owns it at startup, so turn it into an
 *  ordinary error that can be retried (and log the matching *.error event so
 *  the retry/rebuild rules see it). */
export function recoverInterruptedProjects(onlyId?: string): void {
  const rows = onlyId
    ? db.query<{ id: string }, [string]>("SELECT id FROM projects WHERE state = 'creating' AND id = ?").all(onlyId)
    : db.query<{ id: string }, []>("SELECT id FROM projects WHERE state = 'creating'").all();
  for (const row of rows) {
    if (projectOps.has(row.id)) continue;
    const opToken = claimProject(row.id);
    try {
      const p = getProject(row.id);
      if (!p || p.state !== "creating") continue;
      const last = db.query<{ type: string }, [string]>(
        `SELECT type FROM events WHERE project_id = ?
           AND type IN ('create.start', 'rebuild.start') ORDER BY id DESC LIMIT 1`,
      ).get(row.id);
      const kind = last?.type === "rebuild.start" ? "rebuild" : "create";
      const message = kind === "rebuild"
        ? "the rebuild was interrupted (the supervisor stopped before it finished) — use Rebuild to try again"
        : "the create was interrupted (the supervisor stopped before it finished) — try Create again";
      db.query("UPDATE projects SET state = 'error', error = ? WHERE id = ?").run(message, row.id);
      publishState(row.id, "error", message);
      logEvent(row.id, `${kind}.error`, message);
    } finally {
      releaseProject(row.id, opToken);
    }
  }
}

/** Bring a project's recorded state in line with its VM (given what the driver
 *  reports for it; nothing is changed without a report). Returns the state. */
function settle(p: ProjectRow, info: ProjectInfo | null | undefined): string {
  if (projectOps.has(p.id) || !info || info.state === "unknown") return p.state;
  // a stop/start that never finished (the supervisor went away) is settled too
  if (!["running", "stopped", "starting", "stopping"].includes(p.state) || p.state === info.state) return p.state;
  logEvent(p.id, info.state === "running" ? "vm.running" : "vm.stopped", "noticed — changed outside sadbox");
  if (info.state === "running" && p.state === "stopped") {
    // booted by hand: it has no proxy relay or tmux yet — finish the start
    startProject(p.id).catch(() => {});
    return "starting";
  }
  db.query("UPDATE projects SET state = ? WHERE id = ?").run(info.state, p.id);
  publishState(p.id, info.state);
  if (info.state !== "running") forgetVm(info.ref);
  return info.state;
}

async function stopProjectLocked(id: string, opts: { backup?: boolean } = {}): Promise<ProjectRow> {
  const p = getProject(id);
  if (!p || p.state === "destroyed") throw new Error("project not found");
  if (p.state === "creating") throw new Error("this project is busy — try again in a moment");
  const ref = refFor(p.name);
  db.query("UPDATE projects SET state = 'stopping' WHERE id = ?").run(id);
  publishState(id, "stopping");
  try {
    // what the terminal looked like, while the VM can still answer; the
    // periodic capture covers a force-stop or a crash
    if (p.state === "running") {
      await captureWorkspace({ id: p.id, name: p.name, history_key: p.history_key, ref })
        .catch((e) => logEvent(id, "workspace.capture.error", String(e)));
      await captureAgentSettingsIfRunning(p);
    }
    // a stop is the last moment the disk is idle: keep what changed since the
    // last copy, so work done outside an agent survives what comes next. A
    // restart skips it: the disk is not replaced, and a wedged VM must not
    // hold the restart up.
    if (opts.backup !== false) {
      await snapshotOnStop({ projectId: p.id, ref, trigger: "stop" })
        .catch((e) => logEvent(id, "workdir.backup.error", `before stop: ${e instanceof Error ? e.message : e}`));
    }
    await driver.stop(ref);
    db.query("UPDATE projects SET state = 'stopped' WHERE id = ?").run(id);
    publishState(id, "stopped");
    logEvent(id, "vm.stop");
  } catch (e) {
    db.query("UPDATE projects SET state = ? WHERE id = ?").run(p.state, id);
    publishState(id, p.state);
    logEvent(id, "vm.stop.error", String(e));
    throw e;
  } finally {
    forgetVm(ref);
  }
  return getProject(id)!;
}

export async function stopProject(id: string, opts: { backup?: boolean } = {}): Promise<ProjectRow> {
  const opToken = claimProject(id);
  try {
    return await stopProjectLocked(id, opts);
  } finally {
    releaseProject(id, opToken);
  }
}

export interface StopAllResult {
  stopped: string[];
  failed: { id: string; name: string; error: string }[];
}

/** Stop every VM the database thinks is up, a few at a time. Used when the
 *  supervisor is about to go away for good (a container or a pod): each guest
 *  powers itself off and syncs its disk, instead of being killed with the
 *  supervisor. Failures are reported, not thrown — the caller is leaving. */
export async function stopAllProjects(opts: { backup?: boolean; concurrency?: number } = {}): Promise<StopAllResult> {
  const rows = db.query<{ id: string; name: string }, []>(
    "SELECT id, name FROM projects WHERE state IN ('running', 'starting', 'stopping', 'creating') ORDER BY name").all();
  const queue = [...rows];
  const stopped: string[] = [];
  const failed: StopAllResult["failed"] = [];
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      try {
        await stopProject(row.id, { backup: opts.backup ?? false });
        stopped.push(row.name);
      } catch (e) {
        failed.push({ id: row.id, name: row.name, error: e instanceof Error ? e.message : String(e) });
      }
    }
  };
  // a stop is a guest round trip plus a wait for the VMM to exit; doing them
  // all at once makes a busy host thrash exactly when it is shutting down
  const workers = Math.max(1, Math.min(opts.concurrency ?? 4, rows.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return { stopped, failed };
}

/** Start the daemons of the optional apps this VM has. The guest has no init:
 *  without this a Docker VM would boot with its packages but no daemon. A
 *  failure is logged and does not stop the VM from starting. */
async function startAppServices(id: string, ref: string, p: ProjectRow): Promise<void> {
  for (const app of storedAppIds(p.optional_apps).map(optionalApp)) {
    try {
      if (await startAppInGuest(ref, app)) logEvent(id, "app.service", `${app.label} daemon started`);
    } catch (e) {
      logEvent(id, "app.service.error", `${app.label}: ${e instanceof Error ? e.message : e}`);
    }
  }
}

/** Boot a project's stopped VM and put back what does not survive a shutdown:
 *  the proxy relay (its only way out), current secrets, the tmux session, and
 *  the terminal workspace it last had. Also safe on a VM that is already up —
 *  it just repairs those, and leaves the running workspace alone. */
async function startProjectLocked(id: string): Promise<ProjectRow> {
  const p = getProject(id);
  if (!p || p.state === "destroyed") throw new Error("project not found");
  if (p.state === "creating") throw new Error("this project is busy — try again in a moment");
  const ref = refFor(p.name);
  const before = await driver.inspect(ref);
  if (before.state === "unknown") {
    throw new Error("this project's VM no longer exists — use Rebuild to recreate it from its source");
  }
  let booted = before.state !== "running"; // this call really starts it
  db.query("UPDATE projects SET state = 'starting', error = NULL WHERE id = ?").run(id);
  publishState(id, "starting");
  try {
    if (booted) await driver.start(ref);
    // The KVM/vz boot waits for the agent's announcement, so one ping proves
    // it. The CLI backend has no agent: poll it (a short ping, not a full
    // shell probe) until it answers (S-03).
    let up = await driver.ping(ref, 5_000).catch(() => false);
    // The VMM says the VM is running, but its guest channel is gone (a stuck
    // vfkit or Cloud Hypervisor, say): start() replaces it rather than leaving
    // a VM that reads as running yet cannot be reached.
    if (!up && !booted && (driver.name === "vz" || driver.name === "kvm")) {
      await driver.start(ref);
      booted = true;
      up = await driver.ping(ref, 5_000).catch(() => false);
    }
    if (!up && driver.name === "container") {
      for (let i = 0; i < 30 && !up; i++) {
        await Bun.sleep(500);
        up = await driver.ping(ref, 5_000).catch(() => false);
      }
    }
    if (!up) throw new Error("the VM started but is not responding");

    const info = await driver.inspect(ref);
    if (info.isolated) {
      openProjectSocket(id);
      // Fresh relay and fresh carriers: on a repair of an already-running VM
      // the old relay still holds idle carriers whose host ends were closed,
      // and those would reset the next in-VM request.
      await restartGuestRelay(ref);
      redialProjectSocket(id);
    }
    void warmGuestBridge(ref); // A-02: the guest relay behind forwards/routes/links
    // Rewrite the proxy env for every start: a project created before a
    // supervisor upgrade (one that added PI_PROXY, say) picks the current
    // variables up without a rebuild. An isolated VM cannot work without it,
    // so there it fails the start; on the unenforced NAT network it is
    // best-effort, as at create.
    try {
      await writeGuestNetEnv(ref, p);
      logEvent(id, "proxy.configure", info.isolated ? "egress only via supervisor" : "egress routed via supervisor (not enforced)");
    } catch (e) {
      logEvent(id, "proxy.configure.error", String(e));
      if (info.isolated) throw new Error(`could not connect the VM to the egress proxy: ${e instanceof Error ? e.message : e}`);
    }
    await startAppServices(id, ref, p); // daemons (Docker) are not an init's job here
    await syncProjectRouteHosts(id); // a route added while it was stopped still reaches Vite
    await migrateGitToken(p).catch((e) => logEvent(id, "vault.git.migrate.error", String(e)));
    try { await injectVault(id); }
    catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logEvent(id, "vault.inject.error", msg);
      // never leave a shell with the previous env file: fail the start and put
      // a VM we just booted back down so the stale values are not reachable
      if (booted) await driver.stop(ref).catch(() => {});
      throw new Error(`could not write the project's secrets into the VM: ${msg}`);
    }
    await applyLoginsQuietly(p);
    await applyAgentSettingsQuietly(p);
    void loginTick(p.id).catch(() => {}); // pick up a login made in this VM before it stopped
    const tmux = await driver.exec(ref, ["sh", "-c",
      `tmux has-session -t ${config.tmuxSession} 2>/dev/null || ` +
      `tmux new-session -d -s ${config.tmuxSession} -c ${config.guestWorkdir}`]);
    if (tmux.exitCode !== 0) throw new Error(`tmux start failed: ${tmux.stderr}`);
    // put back the windows/panes this project had when it stopped (a setting;
    // a failure leaves the one fresh shell and is logged). Only on a real
    // boot: calling Start on a running VM repairs it and must not replace the
    // agents its terminal is using.
    if (booted) {
      const restored = await restoreWorkspace({ id: p.id, name: p.name, history_key: p.history_key, ref })
        .catch((e) => { logEvent(id, "workspace.restore.error", String(e)); return { restored: false, windows: 0, panes: 0 }; });
      if (restored.restored) logEvent(id, "workspace.restore", `${restored.windows} window(s), ${restored.panes} pane(s)`);
    }
    db.query("UPDATE projects SET state = 'running' WHERE id = ?").run(id);
    publishState(id, "running");
    logEvent(id, "vm.start");
  } catch (e) {
    const now = await driver.inspect(ref).catch(() => null);
    const back = now?.state === "running" ? "running" : "stopped";
    db.query("UPDATE projects SET state = ? WHERE id = ?").run(back, id);
    publishState(id, back, String(e));
    logEvent(id, "vm.start.error", String(e));
    throw e;
  } finally {
    forgetVm(ref);
  }
  noteConnectionOk(id, ref);
  return getProject(id)!;
}

export async function startProject(id: string): Promise<ProjectRow> {
  const opToken = claimProject(id);
  try {
    return await startProjectLocked(id);
  } finally {
    releaseProject(id, opToken);
  }
}

/** Shut a running VM down and boot it again. Everything on its disk — the
 *  workdir, installed packages, agent logins — is kept; what was running in it
 *  (agents, terminals, dev servers) ends. A stopped VM is simply started. */
export async function restartProject(id: string): Promise<ProjectRow> {
  const initial = getProject(id);
  if (!initial || initial.state === "destroyed") throw new Error("project not found");
  if (initial.state === "creating") throw new Error("this project is busy — try again in a moment");
  const opToken = claimProject(id);
  try {
    const p = getProject(id);
    if (!p || p.state === "destroyed") throw new Error("project not found");
    if (p.state === "creating") throw new Error("this project is busy — try again in a moment");
    if (p.state === "stopped") return await startProjectLocked(id);
    await stopProjectLocked(id, { backup: false });
    return await startProjectLocked(id);
  } finally {
    releaseProject(id, opToken);
  }
}

/** Last-resort repair after a running VM stayed unreachable (core/connectivity):
 *  kvm/vz replace a wedged VMM and restore the workspace; a container VM whose
 *  guest channel cannot be re-established is restarted. The disk is kept. */
export async function recoverProjectConnection(id: string): Promise<boolean> {
  const initial = getProject(id);
  if (!initial || initial.state !== "running" || projectOps.has(id)) return false;
  let opToken: symbol;
  try { opToken = claimProject(id); } catch { return false; }
  try {
    const p = getProject(id);
    if (!p || p.state !== "running") return false;
    const ref = refFor(p.name);
    if (await driver.ping(ref, 5_000).catch(() => false)) return false; // already back
    const how = driver.name === "container" ? "restarting the VM" : "replacing its VMM";
    logEvent(id, "connection.recover", `${how} (the guest channel stayed unreachable)`);
    if (driver.name === "container") {
      await stopProjectLocked(id, { backup: false });
      await startProjectLocked(id);
    } else {
      await startProjectLocked(id);
    }
    return true;
  } finally {
    releaseProject(id, opToken);
  }
}

const MB = 1024 * 1024;

/** Give a project's VM a different amount of memory. A VM takes its size when
 *  it boots, so a running one is shut down and started again: what was running
 *  in it (agents, terminals) ends, everything on its disk stays. A stopped VM
 *  just boots with the new size next time. */
export async function setProjectMemory(id: string, memory: unknown) {
  const memoryMB = validMemoryMB(memory);
  const initial = getProject(id);
  if (!initial || initial.state === "destroyed") throw new Error("project not found");
  const opToken = claimProject(id);
  try {
    const p = getProject(id);
    if (!p || p.state === "destroyed") throw new Error("project not found");
    if (!["running", "stopped"].includes(p.state)) throw new Error("this project is busy — try again in a moment");
    const ref = refFor(p.name);
    const before = await driver.inspect(ref);
    if (before.state === "unknown") throw new Error("this project's VM no longer exists — use Rebuild to recreate it from its source");

    const wasRunning = before.state === "running";
    if (wasRunning) await stopProjectLocked(id);
    try {
      await driver.setMemory(ref, memoryMB);
      db.query("UPDATE projects SET memory_mb = ? WHERE id = ?").run(memoryMB, id);
      forgetVm(ref); // a stopped VM's recorded size changed
    } finally {
      // back up either way — with the new size, or as it was
      if (wasRunning) await startProjectLocked(id);
    }

    // ask the VM itself: null when it is stopped or does not say
    let applied: boolean | null = null;
    if (wasRunning) {
      const limit = (await driver.stats(ref, QUERY_TIMEOUT_MS).catch(() => null))?.memoryLimitBytes;
      if (limit != null) applied = limit === memoryMB * MB;
    }
    logEvent(id, "vm.memory", `${memoryMB} MB` + (wasRunning ? " · restarted" : "") + (applied === false ? " · the VM still reports its old size" : ""));
    return { id, state: getProject(id)!.state, memoryMB, restarted: wasRunning, applied };
  } finally {
    releaseProject(id, opToken);
  }
}

/** Give a project's VM a different number of vCPUs. A VM takes its count when
 *  it boots, so a running one is shut down and started again — exactly as for
 *  memory: what was running ends, everything on its disk stays. */
export async function setProjectCpus(id: string, cpus: unknown) {
  const count = validCpus(cpus);
  const initial = getProject(id);
  if (!initial || initial.state === "destroyed") throw new Error("project not found");
  const opToken = claimProject(id);
  try {
    const p = getProject(id);
    if (!p || p.state === "destroyed") throw new Error("project not found");
    if (!["running", "stopped"].includes(p.state)) throw new Error("this project is busy — try again in a moment");
    const ref = refFor(p.name);
    const before = await driver.inspect(ref);
    if (before.state === "unknown") throw new Error("this project's VM no longer exists — use Rebuild to recreate it from its source");

    const wasRunning = before.state === "running";
    if (wasRunning) await stopProjectLocked(id);
    try {
      await driver.setCpus(ref, count);
      db.query("UPDATE projects SET cpus = ? WHERE id = ?").run(count, id);
      forgetVm(ref); // a stopped VM's recorded count changed
    } finally {
      // back up either way — with the new count, or as it was
      if (wasRunning) await startProjectLocked(id);
    }

    // ask the guest itself: the runtime's own record can lag behind the edit
    let applied: boolean | null = null;
    if (wasRunning) {
      const r = await driver.exec(ref, ["nproc"], { timeoutMs: QUERY_TIMEOUT_MS }).catch(() => null);
      const n = r?.exitCode === 0 ? Number(r.stdout.trim()) : NaN;
      if (Number.isInteger(n) && n > 0) applied = n === count;
    }
    logEvent(id, "vm.cpus", `${count} vCPU` + (wasRunning ? " · restarted" : "") + (applied === false ? " · the VM still reports its old count" : ""));
    return { id, state: getProject(id)!.state, cpus: count, restarted: wasRunning, applied };
  } finally {
    releaseProject(id, opToken);
  }
}

// The branch each VM has checked out, for the projects list. Asking a VM costs
// an exec, so it is asked at most every config.branchTtlMs (30 s); the answer is
// kept in the database, so a stopped VM — or a restarted supervisor — still
// shows the last one. Actions that can change it call noteBranch/touchBranch,
// which makes the next poll ask at once.
const branchAsked = new Map<string, { at: number; asking?: Promise<void> }>();
function markBranchAsked(id: string): void {
  const e = branchAsked.get(id);
  if (e) e.at = Date.now(); else branchAsked.set(id, { at: Date.now() });
}
/** Record the branch a VM has checked out, whoever found out. Returns it. */
export function noteBranch(id: string, branch: string): string {
  db.query("UPDATE projects SET branch = ? WHERE id = ? AND branch IS NOT ?").run(branch, id, branch);
  markBranchAsked(id);
  return branch;
}
/** The branch may have changed (a commit, merge, sync, push): ask the VM on
 *  the next poll instead of waiting out the TTL. */
export function touchBranch(id: string): void {
  markBranchAsked(id);
}
async function liveBranch(p: ProjectRow, running: boolean): Promise<string | null> {
  let e = branchAsked.get(p.id);
  if (running && (!e || Date.now() - e.at > config.branchTtlMs)) {
    const first = !e;
    if (!e) branchAsked.set(p.id, (e = { at: 0 }));
    const entry = e;
    entry.asking ??= driver.exec(refFor(p.name), ["sh", "-c",
      `cd ${config.guestWorkdir} && git rev-parse --is-inside-work-tree >/dev/null 2>&1 && ` +
      `{ git symbolic-ref -q --short HEAD || echo "detached at $(git rev-parse --short HEAD)"; }`], { timeoutMs: 4000 })
      .then((r) => { if (r.exitCode === 0 && r.stdout.trim()) noteBranch(p.id, r.stdout.trim()); else entry.at = Date.now(); })
      .catch(() => {})
      .finally(() => { entry.asking = undefined; });
    // with nothing recorded yet the answer is worth a short wait; otherwise the last one serves while it refreshes
    if (first && !p.branch) await Promise.race([entry.asking, new Promise((r) => setTimeout(r, 1500))]);
  }
  return getProject(p.id)?.branch ?? (isEmptyProject(p) ? null : branchFor(p.name));
}

/** `driver.list()` is shared for a second between the projects list, its
 *  refresh and anything else asking during the same tick. */
let liveList: { at: number; value: ProjectInfo[]; running: Promise<ProjectInfo[]> | null } = { at: 0, value: [], running: null };
function listLiveVms(): Promise<ProjectInfo[]> {
  if (liveList.running) return liveList.running;
  if (liveList.at && Date.now() - liveList.at < 1_000) return Promise.resolve(liveList.value);
  const p = driver.list().then((value) => { liveList.value = value; liveList.at = Date.now(); return value; })
    .catch(() => []).finally(() => { liveList.running = null; });
  liveList.running = p;
  return p;
}
/** A VM was created, started, stopped or destroyed: do not reuse the old list. */
export function forgetLiveList(): void {
  liveList.at = 0;
}

export async function projectsWithLiveState() {
  const rows = listProjects();
  const live = new Map(
    (await listLiveVms()).map((w) => [w.ref, w]),
  );
  const tokens = hasGitTokenMap(rows);
  const current = await Promise.all(rows.map((r) => liveBranch(r, settle(r, live.get(refFor(r.name))) === "running")));
  return rows.map((r, i) => ({
    branch: current[i],
    id: r.id,
    name: r.name,
    image: r.image,
    state: settle(r, live.get(refFor(r.name))),
    source_path: r.source_path,
    source_path_display: displayHostPath(r.source_path),
    sync_folder: syncFolderOf(r),
    sync_folder_display: displayHostPath(syncFolderOf(r)),
    empty: isEmptyProject(r),
    source_kind: sourceKindOf(r),
    source_branch: r.source_branch,
    ...remoteFields(r.git_remote),
    has_git_token: tokens.get(r.id) ?? false,
    error: r.error,
    created_at: r.created_at,
    last_used_at: r.last_used_at,
    apps: JSON.parse(r.apps),
    live: live.get(refFor(r.name)) ?? null,
   }));
 }

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)} MB`;

function shellArg(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

