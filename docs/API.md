# API reference

Every supervisor HTTP and WebSocket endpoint. See the [README](../README.md) for setup and architecture.

| Method | Path | |
|---|---|---|
| GET/POST | `/api/projects` | list (with live VM state and each VM's current `branch`, ordered per `projectSort` setting) / create (`{name, sourcePath?, apps?, optionalApps?, secretIds?: vault item ids, git?: {remote, token?}}` — omit `sourcePath` to clone `git.remote` in the VM) |
| POST | `/api/projects/:id/used` | record that the project was opened in the dashboard, terminal or editor (`last_used_at` drives the last-used list order) |
| GET | `/api/projects/:id/details` | full detail: resources, tmux, git, folder, optional apps (installed + versions) |
| GET | `/api/projects/:id/resources` | light, frequently-polled CPU/memory/disk snapshot for the detail view's live graph |
| GET | `/api/projects/:id/resources/history?range=3m` | sampled history for the graph (`15m`, `1h`, `12h`; downsampled) |
| GET | `/api/projects/:id/events?after=` | the project's event log, oldest first — the create form's progress; `log.*` entries are raw command output (credentials redacted) for the **Logs** tab |
| DELETE | `/api/projects/:id` | destroy VM |
| POST | `/api/projects/:id/start`, `…/stop`, `…/restart` | boot a stopped VM / shut a running one down / stop and boot it again (its disk is kept) |
| POST | `/api/projects/:id/sync` | sync-back (`{force?: bool}` overwrites files changed in the folder) |
| GET | `/api/projects/:id/term/links` | links currently on the project's terminal (wrapped URLs re-joined) |
| POST | `/api/projects/:id/term/upload?name=` | upload one file's bytes (the request body, up to 100 MB) to `/tmp/sadbox-uploads` in the VM and type its path into the active tmux pane; returns `{path, name, size, inserted}` |
| GET | `/api/projects/:id/sessions` | the conversations in this project's history store (`{sessions, projectName, storeKey, legacy}`), newest first; read-only and works while the VM is stopped |
| POST | `/api/projects/:id/sessions/open` | `{tool, sessionId}` — start the VM if stopped, then resume that conversation in a tmux window (refused unless the id is in this project's store) |
| DELETE | `/api/projects/:id/sessions/:tool/:sessionId` | delete one saved conversation from this project's store (transcript, Claude's rewind history, or the opencode rows); only an id the index lists |
| POST | `/api/projects/:id/rebuild` | destroy + recreate the VM from the project's original source (keeps vault access, net rules, agent history) |
| GET | `/api/apps` | optional apps a VM can be given (`{apps}` — Blender, Docker) |
| POST/DELETE | `/api/projects/:id/apps`, `…/apps/:appId` | install an optional app into the running VM (`{id}`) / remove it |
| POST | `/api/projects/:id/apps/:appId/update` | upgrade an installed optional app to the newest package in the VM's Debian release (and restart its daemon) |
| POST | `/api/projects/:id/push` | copy the folder's changed files into the VM, never env files (`{force?: bool}` overwrites uncommitted work in the VM) |
| GET | `/api/projects/:id/net/requests?before=&limit=` | stored request log, paged back from a timestamp (without `before`: the live view's recent requests + pending approvals) |
| GET | `/api/projects/:id/net/hosts?since=` | requests per host since a timestamp (default 24 h) |
| GET | `/api/projects/:id/sync/status` | count of uncommitted files in the VM |
| PUT | `/api/projects/:id/memory` | `{memoryMB}` — change this VM's memory; a running VM is restarted to take it (disk kept) |
| PUT | `/api/projects/:id/cpus` | `{cpus}` — change this VM's vCPUs; a running VM is restarted to take it (disk kept) |
| PUT/DELETE | `/api/projects/:id/sync-folder` | connect (`{path}`) / disconnect a local folder — for a project cloned from a git URL, or an empty one whose workdir is a repository |
| PUT | `/api/projects/:id/git-remote` | add or change the workdir's `origin` (`{remote, token?}`); a token becomes a vault item, never enters the VM. Project list/detail responses show embedded credentials redacted and set `git_remote_has_credentials` |
| POST | `/api/projects/:id/git-init` | make an empty project's workdir a git repository (`git init` on `main`; nothing is committed) |
| GET | `/api/projects/:id/checkpoints` | the workdir checkpoint timeline (`{dir, checkpoints: [{file, path, bytes, at, label, trigger, pinned}]}`), newest first |
| POST | `/api/projects/:id/checkpoints` | copy the workdir now (`{label?}`); returns `{ok, checkpoint}` or 409 when the project has no VM or backups are disabled |
| PATCH/DELETE | `/api/projects/:id/checkpoints/:file` | change `{label?, pinned?}` / remove a checkpoint from this machine |
| POST | `/api/projects/:id/checkpoints/:file/restore` | write one back over the VM's workdir (files it does not hold are left alone; the work in the VM is copied out first as a `Before restore` checkpoint; unsafe paths, escaping links, special files and unsupported sparse metadata are refused) |
| GET | `/api/projects/:id/backups` | legacy alias for the same copies (`{dir, backups}`), newest first |
| POST | `/api/projects/:id/backups/:file/restore` | legacy alias for restoring a checkpoint |
| GET/PUT | `/api/projects/:id/vault` | the items a project may use, with the placeholder its VM holds for each / set them (`{itemIds}`) |
| GET/POST | `/api/vault` | list items (no secret values) / create (`{name, value, kind?: "secret"\|"variable", type?: "string"\|"number"\|"json", mode?: "proxy"\|"fetch", inEnv?, askOnFetch?, swapUrl?, swapBody?, bindings?, projectIds?}`) |
| GET/PATCH/DELETE | `/api/vault/:id` | one item / change it (an empty `value` keeps the old one) / delete it |
| GET | `/api/vault/:id/value` | reveal the value (the eye icon; logged) |
| PUT | `/api/vault/:id/projects` | `{projectIds}` — the projects that may use the item |
| POST/DELETE | `/api/vault/:id/bindings`, `/api/vault/:id/bindings/:bid` | add (`{host, path?, method?, header?, expiresAt?}`) / remove a host a proxy item may be sent to |
| DELETE | `/api/vault/:id/grants/:projectId` | take back a project's "fetch without asking" |
| GET | `/api/agents` | `{logins, settings, history, liveKeys}` — the logins sadbox keeps (never their values), shared agent settings per tool (`files`, `fromProject`, `capturedAt`, `bytes`; never the file contents), and stored history per project (`liveKeys` are the store keys a live project has mounted) |
| POST | `/api/agents/apply`, `/api/agents/settings/apply`, `/api/agents/claude/refresh` | copy the logins into every running VM now / copy the shared settings into every running VM now / refresh the Claude login now |
| DELETE | `/api/agents/logins/:tool/:provider`, `/api/agents/settings/:tool`, `/api/agents/history/:key` | forget a login / forget the shared settings for one tool (Claude Code, omp or opencode); unchanged VM files are not recaptured until they change / delete a stored history by its key (refused while a live project has it mounted) |
| GET | `/api/history` | stored agent history per project (each item's `key`, `projectId`, `name`, `legacy`) |
| GET | `/api/system/status` | whether the VM backend is ready (Apple's `container` service on a Mac; KVM, Cloud Hypervisor and its kernel on Linux), and why not |
| GET | `/metrics` | Prometheus text exposition on the supervisor port; requires `Authorization: Bearer $SADBOX_METRICS_TOKEN` and is 404 when no token is configured |
| PUT | `/api/projects/:id/network` | `{cutoff: true\|false}` — cut the VM off from every network, or let it out again |
| PATCH | `/api/projects/:id/net/rules/:rid` | `{scope: "global"\|"project"}` — move a rule between this project and all projects (a `source: "vault"` allow, id `vault-…`, is read-only: 409) |
| GET/PUT | `/api/settings` | default VM resources (CPUs, memory, disk) for new projects, `projectSort` (`created` or `last_used`; default `created`), the base-image tool pins, `restoreWorkspace` (recreate the tmux layout on start), `resumeAgents` (run each pane's resume command) and `contextCompactPercent` (offer `/compact` above this context-window share, 40–95, default 70) |
| GET | `/api/toolchain` | agents/tools + versions baked into the base image (`?refresh=1` to re-probe) |
| GET | `/api/tools/latest` | latest releases of the updatable agent tools (cached; `?refresh=1` to re-check) |
| POST | `/api/projects/:id/tools/:key/update` | update Claude Code, omp, opencode or Bun inside the VM (`{version}` installs a pin instead of latest) |
| POST | `/api/base-image/build` | build the base image now with the saved version pins |
| GET | `/api/fs/dirs?path=` | folder picker (lists subdirs, flags git repos) |
| WS | `/projects/:id/term?cols&rows` | terminal (binary = bytes, text = JSON control) |
| GET | `/api/projects/:id/net/stream` | SSE live feed: snapshot + request/pending/resolved events |
| GET | `/api/projects/:id/net/requests` | recent requests + pending approvals (non-SSE) |
| POST | `/api/projects/:id/net/approvals/:aid` | resolve a held request (`{action, duration}`) |
| GET/POST | `/api/projects/:id/net/rules`, DELETE `…/:rid` | per-project allow/block rules |
| GET/POST | `/api/projects/:id/net/headers`, DELETE `…/:hid` | per-project header rewrites |
| GET/POST | `/api/projects/:id/files?path=` | list a workdir folder / create a folder (`{path}`) |
| GET | `/api/projects/:id/files/status` | git state per path (`new`/`modified`/`deleted`/`renamed`/`conflict`/`ignored`) behind the editor tree's colours, which files are staged (`all`/`some`), and the branch, its upstream and ahead/behind counts |
| GET | `/api/projects/:id/file/head?path=` | the file as last committed (what the editor's changed-line marks are measured against) and as staged |
| POST | `/api/projects/:id/files/stage` | `{paths: [...] \| "all", on}` — stage or unstage whole files/folders |
| POST | `/api/projects/:id/files/commit` | `{message, amend?}` — commit what is staged, in the VM (`amend`: rewrite the last commit) |
| GET | `/api/projects/:id/files/commit` | the last commit's short sha and message |
| GET | `/api/projects/:id/files/branch` | the VM's current branch and the ones it could switch to |
| POST | `/api/projects/:id/files/branch` | `{name, create?}` — switch the VM to a branch, or create one |
| POST | `/api/projects/:id/files/discard` | `{paths: [...] \| "all"}` — throw away uncommitted changes (new files are deleted) |
| GET | `/api/projects/:id/files/stash` | the VM's stashes |
| POST | `/api/projects/:id/files/stash` | `{action: "push" \| "pop" \| "drop", index?, message?}` |
| POST | `/api/projects/:id/files/push` | `{force?}` — push the VM's branch to its `origin` (`force`: `--force-with-lease`) |
| PUT | `/api/projects/:id/file/index` | `{path, content, expect?}` — set what is staged for the file (`content: null` = nothing staged); the workdir file is untouched |
| GET | `/api/projects/:id/files/index` | every non-ignored file (editor quick-open) |
| POST | `/api/projects/:id/files/rename` | rename or move (`{from, to}`) |
| GET/PUT/DELETE | `/api/projects/:id/file?path=` | read / save (`{path, content, baseHash, force?}` — 409 if it changed in the VM) / delete |
| GET/POST | `/api/projects/:id/links`, DELETE `…/:lid` | project links: `{outgoing, incoming}` / allow this VM to reach another project's port (`{to, port}`, `to` = id or name) / remove (from either end) |
| GET/POST | `/api/projects/:id/forwards`, PATCH/DELETE `…/:fid` | port forwards (`{hostPort, guestPort, access}`) — host port → VM port; `access` is `signin` (default) or `open`, and PATCH `{access}` switches it |
| GET | `/forwards/:fid/open?next=/path` | open a forward in the browser: a sign-in forward gets a one-time ticket at its own address |
| GET/POST | `/api/projects/:id/routes`, PATCH/DELETE `…/:rid` | named routes (`{name, guestPort, access}`) — `<name>.<SADBOX_ROUTE_DOMAIN>` → VM port; `access` is `signin` (default) or `open`, and PATCH `{access}` switches it |
| GET | `/routes/:rid/open?next=/path` | open a named route in the browser: a sign-in route gets a one-time ticket at its own host |
| GET/POST | `/api/net/rules`, DELETE `/api/net/rules/:id` | global allow/block rules |
| GET/POST | `/api/net/headers`, DELETE `/api/net/headers/:id` | global header rewrites |
| GET | `/api/net/pending` | `{projectId: count}` pending approvals (nav badges) |
| GET | `/api/net/ca` | download the proxy CA (`.crt`) |
| POST | `/api/auth/login`, `/api/auth/logout` | sign in (`{password}` → session cookie) / sign out |
| GET | `/api/auth/status` | `{enabled, signedIn}` |

Every endpoint except `/api/auth/login` and `/api/auth/status` needs the session
cookie (`401` otherwise). Inside a VM, `http://vault.sadbox.internal/v1/` and
`/v1/NAME` are answered by the proxy (see Vaults), never by this API.

