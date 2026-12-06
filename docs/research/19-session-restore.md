# Session restore — returning to the agent workspace after a restart

> **Status: Phase 3 built 2026-12-07.** Branch `feature/agent-session-restore`.
> Step 0 (history keyed by project id), Phase 1 (the session index and picker),
> Phase 2 (the tmux workspace snapshot, captured every 30 s and before a stop,
> restored on start) and Phase 3 (each restored agent pane runs its resume
> command) are built. Phase 4 (the Linux CH snapshot) is designed here, not
> built. Companion: [13-agent-sessions.md](13-agent-sessions.md) (where each
> agent keeps its history, and how it is mounted).

## The brief

A VM restart currently ends the live agents and terminals. The conversations
themselves are already kept; the user still has to start a shell and type the
agent's resume command by hand. The goal is to **come back to the workspace
after a restart** — the same tmux windows, panes and working directories, with
each agent's conversation resumed — without ever handing one VM's history to
another.

## What already survives a restart

| Thing | Where it lives | Stop / Start | Restart | Rebuild |
|---|---|---|---|---|
| Workdir, installed packages | VM disk | ✅ | ✅ | re-copied / re-cloned |
| Agent conversations, prompt history, SQLite DBs | Host: `~/.sadbox/agents/history/<project-id>/`, mounted | ✅ | ✅ | ✅ |
| Logins | Supervisor (Claude placeholders and proxy) | ✅ | ✅ | ✅ |
| tmux session, panes, layout, scrollback | Inside the VM | ❌ | ❌ | ❌ |
| Running agent processes, in-flight turns, dev servers | Inside the VM | ❌ | ❌ | ❌ |

The terminal already survives a **supervisor** restart: KVM runs Cloud
Hypervisor detached, and Apple `container` keeps its VMs under its own service
(`src/driver/kvm/index.ts`, README *Supported platforms*). The gap is a **VM**
restart: `stopProject` / `restartProject` in `src/core/projects.ts` shut the VM
down; `startProject` boots it and starts one fresh tmux session.

| Event | Live agents / tmux | Conversations |
|---|---|---|
| Supervisor restart, upgrade, `sadbox update` | ✅ the VM keeps running (KVM detached; Apple `container` under its service) | ✅ |
| Stop → Start, Restart, Memory/CPU change | ❌ | ✅ |
| Rebuild (VM replaced) | ❌ | ✅ |
| Host reboot / WSL `--shutdown` | ❌ | ✅ (the disk is kept) |
| docker compose restart | ❌ (the VMs stop with the container) | ✅ (the data volume is kept) |

```
stop:     snapshotOnStop → driver.stop (graceful poweroff, then force)
start:    driver.start → proxy/relay → secrets → logins → tmux has-session || new-session
```

So the conversation data is safe. What is missing is reconnecting to it.

## Options

### Option 1 — logical session restore

Capture the terminal layout and relaunch the agents with their own resume
flags. No VM state is saved.

**Capture** (periodically, and once before `driver.stop`):

```sh
tmux list-windows -F '#{window_id}\t#{window_index}\t#{window_name}\t#{window_layout}'
tmux list-panes -a -F '#{window_id}\t#{pane_id}\t#{pane_index}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_pid}\t#{window_layout}'
```

Per pane, record: cwd, foreground process (`claude` / `node` / `omp` /
`opencode`), process start time, and the conversation id:

| Tool | How to find the running conversation | Resume |
|---|---|---|
| Claude Code | `/proc/<pid>/fd/*` usually reaches `~/.claude/projects/<slug>/<uuid>.jsonl`; fall back to the newest transcript in that cwd with an mtime after the process started | `claude -r <uuid>` |
| omp | `/proc/<pid>/fd/*` reaches `~/.omp/agent/sessions/<cwd>/<timestamp>_<id>.jsonl`; fall back to the newest in that cwd | `omp --resume <id>` |
| opencode | `opencode session list --format json` in that cwd (the TUI talks to a shared server, so there is no transcript fd); match by start time | `opencode -s <id>` |

A bare shell pane comes back as a shell in the same cwd. A non-agent program
(vim, a dev server) is **not** relaunched: only shells and the three agents are
allowed, and their commands are built from validated ids, never replayed from
shell history.

**Restore** runs in `startProject` after tmux is up: recreate the windows and
panes, select the saved layout, set each cwd, then send the resume command to
the agent panes. If an id cannot be resolved, leave a shell and let the picker
(Option 3) offer the conversation — a failed capture degrades to manual, never
to "lost".

**Use `--resume`, not `omp --restore`.** `--restore` re-runs an interrupted
turn; auto-running it on every boot can spend tokens and act without a prompt.
`--resume` only opens the conversation and waits.

**Effort:** 0.5–1 day spike (session-id discovery), 3–5 days MVP,
~1.5–2 weeks polished (multi-window, layout edge cases, UI, tests).

### Option 3 — a session picker

Read the history stores on the host (they are already there) and list recent
sessions per project: agent, session id, title/first prompt, cwd, last
activity. **Open** runs the matching resume command in a terminal. Works while
the VM is running or stopped; no capture, no layout restore.

**Effort:** 2–3 days. This is the safe first slice, and it builds the session
index that Option 1 needs anyway.

### The combined design — one core, two surfaces

Option 3 is the read side; Option 1 is the automation on top. Build them as one
feature:

1. **Session index** (host, always available). Read the stores:
   - Claude: `claude/projects/<slug>/*.jsonl` (JSONL header has `sessionId`, `cwd`, first user message)
   - omp: `omp/sessions/<cwd>/<timestamp>_<id>.jsonl`
   - opencode: `opencode/db/opencode.db` (session id, directory, title, updated time), read-only
2. **Workspace snapshot** (written while running). tmux layout + per-pane agent
   and session id, under the project's data.
3. **UI.** A *Sessions & workspace* card on the project page:
   - *Last workspace* — panes and their agents, with **Restore** (stopped: **Start & restore**)
   - *Recent sessions* — the index, with **Open**
   - while running, panes already showing an agent are marked **open**
4. **On start.** Setting *Restore terminal layout on start*; optionally
   *Resume agents on start*. Layout always restores; each agent pane either
   resumes its conversation or comes back as a shell with the picker one click
   away.

The picker makes Option 1's failure mode graceful, and it is the only way to
reach an older session (not just the last workspace).

### Option 2 — true suspend (Linux/KVM only)

Keep the processes running by snapshotting the VM. Cloud Hypervisor v54 (the
pinned version) supports pause → snapshot → restore:

```sh
ch-remote --api-socket=… pause
ch-remote --api-socket=… snapshot file:///path
# later
cloud-hypervisor --api-socket=… --restore source_url=file:///path,resume=true
```

This preserves tmux, agent processes and in-flight work exactly. It is not
available on macOS: Virtualization.framework's save/restore is blocked by a
private entitlement, and Apple `container` has no snapshots
([01-virtualization-backends.md](01-virtualization-backends.md)). So it can
only ever be a KVM capability, with logical restore as the fallback.

Risks a spike must settle:

- **virtiofs reconnect** — the history mount is an external virtiofsd; a
  restored VM references a FUSE session a new daemon does not have. This is
  the biggest unknown.
- **vsock/agent bridge** — guest device state is restored; the host bridge is
  recreated and must re-dial.
- **clock** — `clock_restore_mode` (default `advance`) must not wedge the agents.
- **snapshot size** — guest RAM (1–4 GB per VM) written per stop; GC, quota and
  a *keep suspended VMs* policy are needed.
- **CH version changes** invalidate snapshots; discard and cold boot.
- snapshot files contain guest RAM, including secrets — same trust as the disk.
- docker compose: the snapshot must live on the `sadbox-data` volume.

**Effort:** 2–3 day spike, then ~2–4 weeks to productise (lifecycle states,
storage/GC, reconcile on supervisor start, UI, tests). It is already tracked as
`docs/TODO.md` L7 and stays optional.

CRIU inside the guest is a third possibility; not recommended — PTY, network
and file state make it fragile, and it is more work than CH snapshots.

### Option 4 — start previously-running VMs on boot

A supervisor that remembers which VMs were running and starts them after a
host reboot is 0.5–1 day. It does not preserve anything by itself, but it makes
the logical restore reachable without clicking **Start**. Worth doing with
Phase 2.

## Recommendation and sequence

| Phase | Work | Effort | Value |
|---|---|---|---|
| 0 | History keyed by project id + isolation (`history_key`, marker, legacy move) | **built on this branch** | A VM can never be handed another's conversations |
| 1 | Session index + picker (`GET /api/projects/:id/sessions`, *Sessions* card) | **built** (2026-12-06) | Resume any conversation, even with the VM stopped |
| 2 | Capture tmux layout + restore on start (setting) | **built** (2026-12-06) | The workspace comes back after a restart |
| 3 | Optional auto-resume of agent panes on start | **built** (2026-12-07) | No clicks after a restart |
| 4 | CH snapshot spike (Linux), only if mid-turn continuity matters | 2–3 days spike | True suspend; never on macOS |

Phase 1 must settle session-id discovery first; Phase 2 then uses the same
resolver. Phase 0 is the prerequisite the owner asked for: history is tagged
by project id and cannot cross VMs.

## Design detail — history keyed by project id (built)

**Store.** `~/.sadbox/agents/history/<project-id>/<tool>/…` (previously
`<project-name>`). A new project always gets its own id-keyed folder, even
under a name used before. The id is `projects.id` (8 hex chars from
`crypto.randomUUID().slice(0, 8)`), stable across Rebuild and Destroy; a row
left in error by a failed create is retried with the same id.

**Marker.** `.sadbox-history.json` at the store root (not inside any mounted
subfolder) records `{version, projectId, projectName}`. A new id-keyed store
must carry it: if its folder already exists with content and no marker (a
pre-v0.9 name-keyed store whose name happens to equal an 8-hex project id),
the mount is refused rather than claimed. `prepareHistory()` also refuses a
store whose marker names another project — a folder copied or renamed into the
wrong place cannot be used.

**DB.** `projects.history_key` (schema v3): `NULL` for every project created
from now on, meaning "use the id". Rows from v0.8 and earlier whose VM had
history mounted get their old **name** here by the one-time migration, because
renaming the folder under a running VM would break the mounts its backend
recorded at create (Apple `container` re-mounts by path on start; KVM's
virtiofsd is already serving the inode).

**Adoption.** `adoptHistory()` runs after the VM is gone — in Rebuild, Destroy
and a retried create — and moves the name folder to the id, writes the marker,
clears `history_key`. If both folders exist (a half-finished earlier move), it
copies only missing files into the id store, never overwriting, and leaves the
old folder as an orphan listed for deletion. Migration is lazy, so a stopped
pre-v0.9 VM can still be started with its recorded name mounts; it moves on its
next rebuild or destroy.

**List and delete.** `listHistory()` matches a folder to a project by id first,
then by a pre-v0.9 `history_key`; anything else is listed as an orphan by its
folder name and is never mounted. `HistoryView` is
`{key, projectId, name, legacy, bytes, updatedAt, tools}`. The Agents page
shows **legacy** for a pre-v0.9 store and deletes by `key`; a key is refused
while a live project has it mounted (`liveHistoryKeys()`).

**Guarantees.**

- A store is mounted only by its owning project's row: the history key is
  `history_key || id`, and `prepareHistory()` is called only with that row.
- Two projects with the same name have different ids and therefore different
  folders; the old name folder is never consulted by a new project.
- One VM per project id exists, so one writer per SQLite store. Legacy rows
  with the same name cannot both be live (the unique index on live names).
- The marker catches a store moved out of place or a name-keyed folder sharing
  a new project's id; the `lstat` checks catch a symlink planted by a VM at any
  mount source.

**Tests.** `src/core/history.test.ts` (same-name separation, marker refusal,
legacy adoption), `src/core/historyrescue.test.ts` (legacy store moves on
Destroy; a new same-name project does not inherit it), `src/api/agents.test.ts`
(`liveKeys`, delete by key, a name-keyed folder is not the live key).

## Design detail — session index and workspace snapshot (to build)

### Session index

A read-only view over the stores, independent of a VM:

```ts
interface AgentSession {
  projectId: string;
  tool: "claude" | "omp" | "opencode";
  id: string;
  title: string;        // first prompt / omp title / opencode title
  cwd: string;          // guest path, e.g. /home/agent/workdir
  updatedAt: string;
  legacy?: boolean;     // a pre-v0.9 store, still readable
}
```

- Read Claude and omp JSONL headers only (`Bun.file().slice` / a line reader),
  not whole transcripts; cache by mtime.
- Read opencode's SQLite read-only (`bun:sqlite` with `readonly: true`), tolerate
  `SQLITE_BUSY`, and fall back to `opencode session list` in the VM when it is
  running.
- A store may be empty or absent; return an empty list, never an error.
- The same code serves the picker and the restore's id resolution.

### Workspace snapshot

```jsonc
{
  "version": 1,
  "projectId": "ab12cd34",
  "capturedAt": "2026-12-06T…",
  "session": "main",
  "windows": [
    { "index": 1, "name": "claude", "layout": "…",
      "panes": [
        { "index": 0, "cwd": "/home/agent/workdir", "agent": "claude", "sessionId": "…" },
        { "index": 1, "cwd": "/home/agent/workdir", "agent": "shell" }
      ] }
  ]
}
```

- Stored under `~/.sadbox/agents/sessions/<project-id>/workspace.json` (same
  id keying as history; one writer, host-only, no secrets).
- Captured by a small guest script through `driver.exec`, every ~30 s while
  running (cheap: a few hundred bytes) and once before `driver.stop`. Periodic
  capture covers a force-stop or host crash.
- Only agent names, validated ids and cwds are stored; commands are not.

### Restore

In `startProject`, after the tmux session exists:

1. If a snapshot exists and the setting is on, destroy the fresh one-shell
   session's extra windows/panes or build into it, recreating windows and
   layout with `tmux new-window` / `split-window` / `select-layout`.
2. For each pane: `cd` to the saved cwd.
3. For an agent pane, send the resume command (`send-keys … C-m`). Use
   `--resume` / `-r` / `-s`; never `omp --restore` automatically.
4. If the id is unknown, leave the shell and log one line; the picker shows the
   conversation.
5. A `Restart` uses the same path; a Rebuild starts fresh (history is there,
   the workspace snapshot is not).

Scrollback is **not** restored (it lives in tmux's memory). The agent TUI
redraws on resume; that is the intended continuity.

### API and UI

- `GET /api/projects/:id/sessions` → `{lastWorkspace, sessions}`; reads the
  index and snapshot; no VM needed.
- `POST /api/projects/:id/sessions/open` `{tool, sessionId}` → starts the VM if
  stopped, opens a terminal pane in the saved cwd and runs the resume command.
- `POST /api/projects/:id/workspace/restore` → runs the restore now.
- Project page: a *Sessions & workspace* card. Settings: the two restore
  toggles above.

### Security

- Only `claude`, `omp`, `opencode` are relaunched; ids are validated
  (`^[0-9a-f-]{36}$` / tool-specific); cwd must be under the project's guest
  home/workdir.
- No shell history, no stored command strings, no secrets in snapshots.
- History stores keep the existing `lstat`/symlink checks; the marker adds
  identity.

## As built — Phase 1 (session index + picker)

**`src/core/sessions.ts`**

- `listAgentSessions(project)` reads only that project's store (the id, or a
  legacy name), never another's. It returns
  `{sessions, projectName, storeKey, legacy}`, newest first, capped at 40.
- **Claude**: `claude/projects/<slug>/<uuid>.jsonl`; the title is the first
  `summary`, else the first user message; cwd comes from the transcript.
- **omp**: `omp/sessions/<bucket>/<timestamp>_<id>.jsonl`; reads the fixed
  title slot, then the `type: "session"` header (`id`, `cwd`, `title`), then
  the first user message. The filename's id suffix is the resume key.
- **opencode**: `opencode/db/opencode.db` read-only (`bun:sqlite`), top-level
  `session` rows ordered by `time_updated`, archived and child sessions
  filtered. A locked or older DB yields no sessions, not an error.
- Only 96 KB of each transcript is read, and only the newest files per bucket,
  so a large store does not turn the page into a scan.
- A cwd outside the guest home (or with `..`) falls back to the workdir; an id
  must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, so a transcript name can
  never become a shell word or a tmux target.
- `openAgentSession(projectId, tool, sessionId)` re-resolves the index and
  refuses any id it does not find (no caller-supplied command). It starts the
  VM when it is stopped, ensures the tmux session, then either selects the
  conversation's existing window (`agent-<tool>-<hash>`) or creates one in the
  saved cwd and types the fixed resume command (`claude -r`, `omp --resume`,
  `opencode -s`). It does not use `omp --restore`.

**API** (`src/api/http.ts`)

- `GET /api/projects/:id/sessions` — read-only, works while stopped.
- `POST /api/projects/:id/sessions/open` `{tool, sessionId}` — 404 when the
  id is not in the store, 400 for a bad tool/id or a VM that will not start.

**UI**

- The project page has a one-line **Agent Sessions (N)** strip
  (`#detail-sessions`), loaded once when the detail opens. It opens a dialog
  (a native `<dialog>`, like Vault and the backup restore) with every
  conversation, a **↻ Refresh**, and each row's tool, title, cwd and last use;
  each row's **Open** button opens `/terminal?id=…&tool=…&session=…` in a tab
  (falling back to the current tab if a popup is blocked). **Delete** removes
  one conversation from the project's store (Claude's transcript and rewind
  history, omp's session file, or opencode's rows — cascading through SQLite);
  it asks first and warns that a live agent should be stopped. The list no
  longer takes over the detail page.
- The terminal page, when given `tool` and `session`, POSTs `sessions/open`
  **before** connecting the WebSocket: a stopped VM is started, the window is
  selected, then the terminal attaches and shows it. A plain Terminal tab is
  unchanged and still gets the 4010 "start VM" path.
- The link is a real `<a target="_blank">`, so mobile popup rules do not apply;
  the resume work happens on the terminal page.

**Tests**: `src/core/sessions.test.ts` (all three parsers, isolation between
projects, legacy store, cwd/id validation, command/window construction, open
refuses an unknown id) and `src/api/sessions.test.ts` (auth, listing,
opening).

**Not built yet**: the tmux layout snapshot and restore on start (Phase 2),
auto-resume (Phase 3), and the CH snapshot spike (Phase 4). Phase 2 still needs
the per-pane mapping (which running process owns which conversation); Phase 1's
index supplies the ids but not the pane association.

## As built — Phase 2 (workspace snapshot and restore)

**Storage.** `~/.sadbox/agents/sessions/<project-id>/workspace.json`, host-only,
mode 0600, written atomically. It holds the tmux windows (name, layout, active),
each pane's guest cwd, and the agent/session id when one could be mapped.
Never commands or terminal output. `forgetWorkspace()` removes it on Rebuild,
Destroy and a retried create.

**Capture** (`src/core/workspace.ts`)

- Guest script: `tmux list-windows` / `list-panes` (ids, names, layout, cwd,
  pid, active) plus `ps` (process tree and elapsed times).
- Every ~30 s for running VMs (`startWorkspaceLoop`, worker pool of 3), and
  once in `stopProject` before the VM goes. A force-stop or host crash loses at
  most the last capture.
- Agent detection walks the pane's process descendants: native `claude` / `omp`
  / `opencode` by `comm`; the Bun/Node entry points by their arguments.
- Session matching uses the Phase 1 index: for a pane's tool + cwd, the newest
  conversation whose transcript changed since that **agent process** started
  (30 s grace). If two panes use the same tool and cwd, both are left without a
  session id rather than risk resuming the wrong conversation. A brand-new
  conversation with no transcript yet is also left alone.
- A stopped VM, an unanswered exec, or an absent tmux session returns null and
  leaves the last snapshot in place.

**Restore** (`startProject`, only when the VM was really stopped and
`Settings → Restore each VM's terminal workspace` is on):

- Replaces the fresh one-shell session: `new-session` for the first window,
  `split-window` in pane order, `select-layout` with the saved layout, then
  `new-window` for the rest.
- Restores cwds (validated under the guest home), window names, and the active
  window/pane.
- **Agent panes**: with Phase 3's `resumeAgents` on they run their resume
  command in place; with it off they come back as shells in the saved cwd. The
  pane's agent and session id are in the snapshot either way.
- An unknown/deleted session, or an ambiguous pane, is just a shell in the
  right cwd. Scrollback is not restored.
- A restore failure leaves one working shell session and is logged
  (`workspace.restore.error`); the VM still starts.
- Calling **Start** on a VM that is already running repairs it and does **not**
  touch its live workspace.

**Setting.** `restoreWorkspace` (default on), in *Settings → Default VM
resources*, saved through `PUT /api/settings`.

**Tests.** `src/core/workspace.test.ts` (capture parsing, agent/session
matching, ambiguity, stopped VM, restore script, setting off, forget, foreign
snapshot), plus the settings test; the full suite is green.

## As built — Phase 3 (auto-resume in place)

**Setting.** `resumeAgents` (default on) — *Settings → Defaults → Resume the
agents in their restored panes*. It only matters with `restoreWorkspace` on.

**Restore.** After the windows, splits, layout and cwds are recreated, each
pane whose `(tool, sessionId)` is still in the project's index gets:

```sh
tmux send-keys -t 'main:<win>.<pane>' -l -- "claude -r '<id>'"
tmux send-keys -t 'main:<win>.<pane>' Enter
```

with the same fixed flags as the picker (`omp --resume`, `opencode -s`). The
command is the same text that was typed by hand before; it opens the
conversation and waits, it does **not** re-run an interrupted turn (no
`omp --restore`). A deleted or ambiguous conversation gets no command and stays
a shell.

A cwd that no longer exists inside the VM falls back to the workdir through a
small `cdir` shell function, so one deleted directory cannot abort the whole
restore.

**No duplicate instance.** The picker (`openAgentSession`) first asks
`findSessionPane()` whether the restored workspace has this conversation, then
checks `#{pane_current_command}` (retrying for up to 3 s while the TUI starts).
If the agent is running there, it selects that window and pane; only otherwise
does it create a new `agent-<tool>-<hash>` window and type the command. Starting
the VM from the picker therefore never opens the same conversation twice.

**Tests.** `src/core/workspace.test.ts` now asserts the resume commands and
Enter, the `resumeAgents`-off path, and `findSessionPane`;
`src/core/sessions.test.ts` asserts the picker selects an already-resumed pane
instead of opening a window; `src/core/settings.test.ts` covers both settings.

**Not built yet**: Phase 4 CH snapshots (Linux only, and it needs a spike to
settle virtiofsd/vsock reconnect). The per-pane mapping is still best-effort
for two panes of the same tool+cwd (both are left unknown); a wrapper or
`/proc/<pid>/fd` is the candidate if that becomes common.

## Failure modes

| Failure | Behaviour |
|---|---|
| No snapshot (first start, force-stop before a capture) | Fresh shell; picker still lists every conversation |
| Session id not resolvable | Shell in the saved cwd; picker offers the session |
| Tool changed its storage layout | Index skips it; the other tools still restore |
| Snapshot from an older version | Ignore (version field) and start fresh |
| Store marker mismatch | Refuse to mount it; log; never expose another project's data |
| Legacy `history_key` with both folders | Merge missing files into the id store, keep the id copy, leave the old folder for deletion |

## Cross-driver matrix

| Driver | History mount | Logical restore | CH snapshot |
|---|---|---|---|
| `container` (Apple silicon) | virtiofs | ✅ (guest is Linux) | ❌ |
| `vz` (Intel Mac) | virtiofs | ✅ | ❌ |
| `kvm` (Linux) | virtiofs, or disk if no virtiofsd | ✅ | possible (spike) |
| docker compose (KVM in container) | host volume | ✅ | snapshot on the data volume |

## Effort summary

| Piece | Estimate |
|---|---|
| History id keying + isolation + tests | ~1–1.5 days (built) |
| Session index + picker + UI | 2–3 days |
| Workspace capture + restore + setting | 3–5 days |
| Auto-resume on start | 1–2 days |
| Auto-start previously-running VMs | 0.5–1 day |
| CH snapshot spike | 2–3 days |
| CH snapshot productised (Linux only) | 2–4 weeks |

Estimates assume one developer familiar with the code, the same pace as the
history store ([13](13-agent-sessions.md) landed in about a day).

## Spike checklist (Phase 1)

1. In a real VM, start each agent in a pane and confirm the saved id can be
   recovered from `/proc/<pid>/fd` (Claude, omp) and from
   `opencode session list --format json` (opencode) — including two panes in
   the same cwd.
2. Confirm `claude -r <id>`, `omp --resume <id>` and `opencode -s <id>` open
   the conversation after a hard kill, with the right cwd.
3. Check what a resumed mid-turn session shows (Claude tool call interrupted,
   omp `--resume` vs `--restore`, opencode).
4. Confirm tmux layout can be recreated across tmux 3.5a, including a single
   pane and a nested split.
5. Check the index against a 30-day-old store (Claude's cleanup period) and an
   empty/legacy store.

## Open questions

- Should *Resume agents on start* default on? Layout-only is safer; agents
  resuming idle is cheap, but three full-screen TUIs at once can surprise.
- Scrollback: accept losing it (proposed), or capture a tail per pane?
- Do we restore the workspace after a **Rebuild** (history is kept, disk is
  new)? Proposed: no.
- For CH snapshots: does virtiofsd survive a pause/restore, and does the
  supervisor's vsock bridge re-dial cleanly? Decide after the spike.
