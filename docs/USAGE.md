# How it works

Detailed behavior of projects, terminals, editor, vaults, agents and network controls. See the [README](../README.md) for the overview and quick start.

```
Browser (dashboard + xterm.js tabs)
   │ REST + WebSocket
Supervisor (Bun/TS, this repo) ── SQLite state, AES-GCM vault + agent logins
   │ ProjectDriver interface
   ├─ macOS (Apple silicon): Apple container CLI ── one microVM per project
   ├─ macOS (Intel): vfkit + Virtualization.framework ── one microVM per project
   │         │ vsock (container exec / sadbox-agent)
   └─ Linux: Cloud Hypervisor on KVM ── one microVM per project
             │ vsock (sadbox-agent, the guest's init: guest/agent)
Guest: Debian + tmux + Bun + node (nvm) + Claude Code + omp + opencode, agent user,
       workdir = your repo copy
```

Everything below works the same on all three. Where this section says `container
exec` (how the supervisor runs a command in a VM), Linux and Intel Macs use the guest agent
over vsock instead.

### Projects list and ordering

- The **Projects** page and sidebar share one order. **Settings → Defaults → Projects list → Sort by** can keep the default **Newest created** order or switch to **Last used**. Typing in the terminal or changing files or git state in the editor (save, create, rename, delete, stage, commit, push, stash, discard, branch) updates `last_used_at`; with **Last used**, that project moves to the top. Merely opening the project page, terminal, or editor does not change the order. Projects with no activity use their creation time as the fallback. The choice is stored by the supervisor and applies to every browser.

### Source, folder and sync

- **Source modes** at create: **(a) local folder** — a git repository is
  copied as `git ls-files --exclude-standard` + `.git` → tar streamed over exec
  stdin (only gitignored paths excluded, full history included; the archive is
  not held in host memory), with an optional git remote for push/sync; a plain
  folder (or a repository with no commit yet) is copied file by file — minus
  build output (`node_modules`, `dist`, `.venv`, `target`, …) and whatever its
  `.gitignore` names — and gets a first commit in the VM, so its workdir is
  still a repository on a `sadbox/<name>` branch. A `.sadboxignore` at the
  top of either kind of folder works like a `.gitignore` (including `!` lines)
  and is applied to every create, rebuild and push;
  or **(b) git repository** — omit the folder and give a remote URL
  (+ token for private) and the VM **clones** it into the workdir. A cloned
  project starts with no local folder, so it pushes to the remote from inside
  the VM — or you **connect a local folder** to it later (detail page → Folder
  & git → *Connect a folder…*) and use **Sync back** like any other project.
  The folder can be a git repository or any other folder.
  or **(c) empty VM** — neither: the workdir starts empty and repositories are
  cloned into it from the terminal (signed in by the vault). The page is not
  stuck that way: it says whether the workdir itself is a repository yet, and
  offers **Make it a repository…** (a `git init` on `main` — nothing is
  committed), then **Connect a remote…** and **Connect a folder…** as for the
  other modes. An `origin` added or changed in the terminal is adopted on the
  next refresh, so the page, the vault's token binding and a Rebuild follow
  the VM; a workdir with an origin counts as a source, and a Rebuild re-clones
  it instead of starting empty. Repositories cloned into a workdir that is not
  a repository itself are listed on its page with their branch and remote —
  commit and push those from the terminal. A remote URL with embedded
  credentials is shown redacted in the UI, API responses and logs; enter the
  full URL again to replace it.
- **Env files never enter a VM**: `.env` and `.env.*` (`.env.local`,
  `.env.production`, …) at any depth, and anything under a `.env` directory,
  are left out of every copy into a VM — create, rebuild and push. Put what
  they hold in a vault.
- **Push to VM** (the other way from *Pull to local*): copies the folder's changed
  files into a running VM as uncommitted changes, the same files a create
  would copy (and the same ignore rules). Size and mtime are compared first,
  so only candidates are hashed and an unchanged push reads no file contents;
  what travels is streamed into the VM, with progress events for a large copy.
  A file the folder no longer has stays in the VM; uncommitted work in the VM
  that exists nowhere else is not overwritten unless you say so.
- **Sync back** (**Sync ▾ → Pull to local**) makes the folder's files match the VM's workdir — committed
  or not, minus gitignored files — and commits nothing: not in the VM (the
  agent's branch, index and loose changes stay as they are) and not in your
  folder (its own `.git` is never written to). You review and commit.
  - Only files that changed since the last sync are written; files the project
    deleted are removed; files it never had are left alone.
  - A file with uncommitted edits in the folder that the VM also changed — or
    a file of yours sitting where a new project file would go — is **not**
    overwritten: the sync stops, lists those files, and offers to overwrite
    them. A file your repository has committed is replaced by the VM's version
    (it shows up in `git diff`; your version stays in the history).
  - What the folder was last given is tracked in `~/.sadbox/sync/<id>.git`.

  A connected folder is only where work goes: **Rebuild** still re-clones the
  remote.

### Terminal and editor

- **Terminal**: xterm.js ⇄ WS ⇄ a PTY in the VM running `tmux new -A -s main`
  (on a Mac, `container exec -it` under `Bun.spawn({terminal})`; on Linux, the
  guest agent's PTY over vsock). Sessions live in the VM and
  survive supervisor restarts. A **Start** after a stop also puts back the tmux
  windows, panes and working directories the VM had, when **Settings → Restore
  each VM's terminal workspace** is on. With **Resume the agents in their
  restored panes** on as well (the default), each agent pane runs its own resume
  command and the conversation opens where it was; nothing is sent to it.
  With that off, the pane is a shell in its old cwd and the
  **Agent Sessions (N)** list resumes the conversation.
  Scrollback is not kept. **📎 Upload** in the toolbar opens the file picker;
  choosing one file streams it into `/tmp/sadbox-uploads` inside the VM and
  types its path (with a trailing space) into the active terminal pane so the
  agent conversation can refer to it. Files of 2 MB or more show a progress
  dialog while they upload (with **Cancel**). Click it again for each
  additional file.
  **🔗 Links** in the toolbar lists every link
  currently on the terminal with **Open** and **Copy** buttons — use it for
  sign-in URLs (e.g. when authorizing an agent's provider): a long URL that a
  full-screen program wraps over several rows, often inside a drawn panel, is
  put back together, which selecting it by hand does not do reliably (a URL
  copied with its tail missing fails with errors like *"Invalid
  code_challenge_method: missing"*). tmux runs with `mouse on`, so to select
  other text hold **⌥ and drag** — this forces a native selection despite
  mouse-reporting mode, and finishing the drag copies it. A selection that is
  just one URL — broken over several rows, panel borders included, or only
  its first row — is copied as the complete link.   **⌘C**/**⌘V** (or
  Ctrl+Shift+C/V) copy the selection and paste. Opening the terminal always
  puts the pane at its newest output, leaving copy mode if it was still
  scrolled back. On a phone, **swipe up or down
  to scroll**: tmux scrolls its own history for it (it enters copy mode, which
  **Esc** or scrolling back to the bottom leaves), and the key row just above
  the on-screen keyboard sends **Esc**, **Tab**, **^C**, **^D** and the arrow
  keys, which a phone keyboard cannot type — **⌨** brings the keyboard back
  after a tap elsewhere.
- **Editor**: **Editor ↗** opens the project's workdir in its own tab — a
  file tree, tabs, syntax highlighting (One Dark, ~55 languages), find
  (**⌘F**), go-to-file (**⌘P**, over everything git tracks or would add), save
  (**⌘S**), and new/rename/delete. Like the terminal it needs nothing running
  in the VM: each read or save is a short command run in the VM. The agent edits the
  same files, so a save is refused if the file changed in the VM since you
  opened it (reload, or overwrite deliberately), and an unedited tab picks up
  the agent's changes when you return to it. It is an editor, not an IDE — no
  language server, debugger or project-wide search — and it handles UTF-8 text
  files up to 2 MB.

### Git in the editor

- **Git in the editor**: everything below runs `git` inside the VM, on the
  VM's repository, as the VM's git identity (`sadbox project <name>`). Nothing
  here touches your local folder — that is still **Sync back**.
  - **Colours**: the tree is coloured by git state as in Zed — green for new
    files, amber for changed ones, blue for renamed, red for conflicts, grey
    for ignored, with folders taking the colour of what changed inside them —
    and follows the agent's work as it happens (checked every 5 s). Tab labels
    carry the same colours; a tab whose file changed in the VM under your
    unsaved edits is amber and italic.
  - **Changed lines**: the gutter marks every line that differs from the last
    commit, as you type — green bar = added, amber bar = modified, red wedge =
    lines removed there. Click a mark to see what the lines were, and
    **Restore** them.
  - **Staging**: the same panel has **Stage**, which puts just that change in
    the next commit; a staged change's mark is hollow, and clicking it offers
    **Unstage**. **Stage file** / **Unstage file** in the status bar does the
    whole open file. Staging saves the file first, so what is staged is what is
    on disk.
  - **Commit**: ✓ above the tree opens the commit box — every changed file
    with a checkbox (ticked = staged, a dash = partly staged), **Stage all** /
    **Unstage all**, a message, and **Commit** (⌘↵). Only what is staged is
    committed. **Amend last commit** rewrites the previous commit instead:
    what is staged joins it and its message is replaced (with nothing staged
    it only rewords).
  - **Push**: for a project with a git remote, **Push** in the commit box
    sends the VM's branch to `origin` from inside the VM — with the VM's
    credentials and through the proxy, so your network rules and approval
    popups apply. A push the remote rejects (it has moved on, or you amended a
    pushed commit) can be repeated with `--force-with-lease` after a
    confirmation.
  - **Branches**: the branch name at the left of the status bar opens a
    picker — the VM's branches, the ones only on the remote (picking one
    creates a local branch tracking it), or type a new name to create a branch
    from where the VM is. Uncommitted changes come along as with `git switch`;
    if they would be overwritten git refuses and nothing is lost. Tabs with
    unsaved edits must be saved or closed first.
  - **Stash**: **Stash** in the commit box puts every uncommitted change away
    (new files too, unsaved tabs are saved into it) and leaves the workdir at
    the last commit. Stashes — including ones made in the terminal — are
    listed there with **Pop** (bring back and remove; kept if it does not
    apply cleanly) and **Drop**.
  - **Discard**: ↶ on a file's row in the commit box puts that file back as
    last committed (a new file is deleted); **Discard all** does it for the
    whole workdir. Both ask first and cannot be undone; ignored files are
    never touched.

  Not there: stashing or pushing a selection, "apply" without removing a
  stash, merge/rebase, history, word-level diff. Use the terminal for those.

### Approvals while you work

- **Approve where you are working**: when something in the VM asks for a host
  no rule covers, the proxy holds the request and a popup appears on the
  terminal and editor tabs with the method, URL and a countdown. **Allow** it
  for just that request, 1 / 5 / 30 minutes, an hour, or always — or **Deny**
  it (once, or "always block"). The command is waiting meanwhile and continues
  as soon as you answer; unanswered requests are denied after 2 minutes. The
  same prompts still appear on the project's detail page, and answering in one
  place clears the other.

### Agents baked in

- **Agents baked in**: Claude Code, [omp](https://omp.sh), and
  [opencode](https://opencode.ai) are installed in the base image (plus Bun +
  git + vim + ripgrep + jq). Run `claude`, `omp`, or `opencode` in the
  terminal. The new-project form lists what a VM ships with and their versions
  (probed from the base image via `/api/toolchain`); the detail view's **Tools
  & apps** card probes the *running VM* itself, so an older VM correctly shows
  which tools it's missing.
- **The VM knows its project's name.** Every shell sources
  `~/.sadbox/net.env`, which exports `SADBOX_PROJECT` and `SADBOX_PROJECT_ID`,
  so an agent started in the workdir can call the work by its own name instead
  of inventing one. It is written at create and again on every start, so an
  existing VM gets it on its next boot — no rebuild needed.

### Optional apps

- **Blender** and **Docker** can be installed in a VM, on top of the base
  image, from the new project form or later from the project's detail view
  (start the VM first). The detail view probes the running VM, so it shows
  whether each one is there and which version. It lives with the
  installed-tool list in the detail view's **Tools & apps** card; **Update**
  runs the VM's package update and installs the newest version its Debian
  release has, and removal is there too.
  - **Blender** is for headless work — render, bake or run Python from the
    terminal, for example `blender -b scene.blend -f 1`. The VM has no
    desktop.
  - **Docker** installs the Docker Engine, CLI, Compose and Buildx. The guest
    has no systemd, so sadbox starts `dockerd` after install, after an update
    and on every VM start; the socket is opened to the agent user, so
    `docker ps` works without `sudo`. The daemon inherits the VM's proxy
    settings, so image pulls go through the egress proxy. The Cloud
    Hypervisor guest kernel does not carry Docker's netfilter/bridge modules,
    so there the daemon starts without bridge networking: run containers with
    `--network=host`, and they share the VM's network (sadbox port forwards
    and named routes reach them); on kernels with the modules, Docker's bridge
    works as usual.
  - The choice is kept on the project: **Rebuild** installs it again in the
    fresh VM. Packages come from Debian (4.3.2 for Blender and 26.1 for
    Docker on the current trixie image) and apt runs through the proxy with
    the provisioning window open, so no approval prompt appears mid-install.
  - The catalog lives in `src/core/apps.ts`; adding an app there puts it on the
    create form and every project page. An app that needs a daemon declares
    how to start, stop and probe it there too.

### Vaults

- **Vaults** (*Vaults* tab): one list of **variables** and **secrets**, typed
  `string` / `number` / `json`, encrypted at rest (AES-256-GCM) in SQLite. A
  variable's value shows in the list; a secret's shows `••••` and an eye icon
  that reveals it (each reveal is logged). Each item is given to the projects
  you tick — on the item, on the create form, or from a project's **Vault…**
  button (the dialog masks secret values and proxy placeholders until the eye
  is clicked) — and has a **mode**:
  - **proxy**: the VM holds a **placeholder** shaped like the token
    (`ghp_sbx…`, same prefix and length), different in every VM and stable
    across restarts. The item lists the hosts it may be sent to (**bindings**:
    `api.github.com`, `*.example.com`, optionally a path like `/v1/*`, a method,
    a header; presets for GitHub, Anthropic, OpenAI). When a request carries the
    placeholder in a header — `Bearer`, `token`, `x-api-key`, or inside git's
    `Basic` auth — over https to a bound host, the proxy swaps in the real
    value; opt in per item to have it swapped in the **URL** and the **body**
    too (JSON, forms, text; up to 1 MiB; a `number` / `json` item becomes a
    typed JSON value). A real value coming back is swapped to the placeholder in
    response headers **and bodies** (streamed, so SSE is not delayed). Sending a
    placeholder to any other host **asks first** (🔑 approval: allowing for a
    window or always adds a binding); over plain http it is refused. Changing
    the value takes effect on the next request. A project with access to a
    proxy item is also **allowed to its bound hosts** (same host, path, method
    and expiry), so `git clone` works without adding network rules; these
    allows show read-only under Network → Rules (🔑 vault · NAME) and go with
    the binding or the access. A block rule still wins over them.
  - **fetch at runtime**: nothing is in the VM until a program asks —
    `sadbox-vault get NAME` (`--json` for the typed value; `sadbox-vault list`
    shows what the VM may use, without values), or
    `http://vault.sadbox.internal/v1/NAME`. The proxy answers that itself, for
    projects ticked for the item only. A **secret's** first fetch from a project
    waits for your answer (once / a window / always, like network approvals;
    "always" can be taken back on the item's card); a variable is served without
    asking. Every read is in the project's request log (name, never the value).
    A proxy item is never served this way.

  Secrets created before Vaults were migrated: proxy ones kept their bindings;
  ones that were written into the VM's env file became fetch items that keep
  being written there (`~/.sadbox/env`, readable in the VM) until you turn
  **+ env file** off on the item. A VM can never reach sadbox's own API — the
  proxy refuses this machine before any rule — so the reveal endpoint is out of
  its reach.

  The **master key** that encrypts these values comes from `SADBOX_MASTER_KEY`
  or `SADBOX_MASTER_KEY_FILE` if either is set. Otherwise on macOS it lives in
  the login **Keychain** (service `dev.sadbox.supervisor`, account
  `master-key`; a custom data dir gets a suffixed account). On first use an
  existing `<data dir>/master.key` is imported there and the file is removed;
  a fresh install creates the key directly in Keychain. `SADBOX_KEYCHAIN=0`
  keeps the data-dir keyfile instead. On Linux with docker compose, mount the
  key as a Compose secret with `docker-compose.master-key.yml` (see
  [INSTALL](INSTALL.md#linux-with-docker-compose)); Kubernetes uses a Secret
  (`SADBOX_MASTER_KEY`). If an explicit `SADBOX_MASTER_KEY` /
  `SADBOX_MASTER_KEY_FILE` differs from an existing `<data dir>/master.key`,
  sadbox refuses to start rather than silently switching keys; copy the old
  key into the secret or remove the old keyfile first.

  The `sadbox key` command inspects and moves the key without printing it:

  - `sadbox key status` — source, Keychain service/account, item and keyfile
    presence, and a short SHA-256 fingerprint.
  - `sadbox key migrate` — import an existing keyfile into the macOS Keychain
    now, verify the readback, and remove the keyfile; without either it creates
    a fresh Keychain key.
  - `sadbox key export` — copy the Keychain key to `<data dir>/master.key`
    (0600) before switching to `SADBOX_KEYCHAIN=0`; it refuses to overwrite a
    different keyfile.

  - **Env refresh and `.env`** — rewriting the env file also maintains a marked
    managed block in `~/workdir/.env` containing **only proxy placeholders**
    (`# >>> sadbox managed (vault placeholders) >>>` … `# <<< sadbox managed <<<`).
    The rest of the file is left alone; the block is replaced on each rewrite
    and removed when no proxy items remain. Real values of fetch items marked
    **+ env file** stay only in `~/.sadbox/env` and are never written into the
    workdir `.env`. Interactive shells reload `~/.sadbox/env` and
    `~/.sadbox/net.env` at each prompt, so vault and proxy changes reach an
    existing shell after the command it is running finishes; processes already
    running keep the environment they started with until restarted.

### Agent logins and history

- **Agent logins** (*Agents* tab): sadbox keeps the agents' logins and puts them
  into each VM at create, rebuild and start, so you log in once.
  - **Claude Code** (claude.ai login): run `/login` in any VM. sadbox makes the
    token exchange itself and keeps the tokens; the VM's
    `~/.claude/.credentials.json` holds **placeholders** with an expiry years
    away. The proxy swaps in the real access token only in the `Authorization`
    header and only to `api.anthropic.com`. sadbox refreshes the login ahead of
    expiry; a refresh a VM asks for is answered by sadbox (at most one real
    refresh a minute), so no VM ever holds a real token or can invalidate the
    others' by rotating it. A VM that already had a real login is taken over
    within five minutes (or at its next start). If a refresh is refused, the Agents page says so — log in
    again in any VM. **Refresh now** and **Forget** are on the page.
  - **API keys** you enter in `omp` or `opencode` are captured from running VMs
    (every five minutes, and when a VM starts) and put into the others. Only
    recognised coding-agent providers are captured; an unknown entry in an
    agent auth file is ignored and never copied to other projects. For a
    provider sadbox knows the host of (Anthropic, OpenAI, DeepSeek, OpenRouter,
    Groq, xAI, Mistral, Moonshot, Together) the key is kept in the **vault**
    as a proxy item for that host, and VMs get a placeholder — the proxy swaps
    the real key in on the provider's own requests, so the key is never
    readable in a VM. Another recognised provider's key is copied in readable,
    like a key you typed there. A provider's item is named after its usual
    variable (`DEEPSEEK_API_KEY`, …), and also serves any project it is applied
    to. Their **OAuth** logins are not shared (a copy stops working once
    another VM refreshes it): log in per VM.
  - **Apply to running VMs** copies the current logins in now.
- **Agent settings** (*Agents* tab): sadbox keeps one copy of the agents'
  user-level preferences and puts it into every VM, so the default model,
  theme, colours and editor settings do not have to be chosen again for each
  new project or after a rebuild.
  - **Claude Code**: `~/.claude/settings.json`, plus selected preference keys
    from `~/.claude.json` (`theme`, `model`, `effortLevel`, `editorMode`, …).
    The keys are merged into each VM's `~/.claude.json`, so its user/project
    fields stay; account and cache fields are never shared.
  - **omp**: `~/.omp/agent/config.yml` (model roles, theme, editor and other
    global settings).
  - **opencode**: `~/.config/opencode/opencode.json(c)` (default model,
    providers, agents) and `~/.config/opencode/cli.json` (theme, colours and
    terminal UI settings).
  - A change made in any running VM is captured within a minute, and before
    that VM is stopped, rebuilt or destroyed. The newest change wins; a VM
    still holding an older setting does not bring it back. Deleting a
    preference file in a VM clears the shared value it held (unless another
    VM has already stored a newer one). New, rebuilt and
    restarted VMs get the stored settings before their agents start; **Apply
    settings to running VMs** copies them into running VMs now, and **Forget**
    removes the stored settings for one agent. Existing VMs keep their current
    files and are not captured again until a setting changes there.
  - This is copy-in, not a shared mount: one VM cannot edit another VM's
    config, and existing VMs do not need a rebuild to pick up settings changed
    elsewhere. Credential files (`auth.json`, `.credentials.json`, `agent.db`,
    `opencode.db`) are never copied, and credential-like keys in JSON, JSONC
    and YAML settings (`apiKey`, API-key env entries, tokens, passwords,
    authorization headers) are stripped. JSONC and omp's YAML are parsed for
    this; comments are preserved only when nothing had to be removed.
    Settings can still contain hooks, permissions or MCP commands, so treat
    them as trusted user config and use **Forget** to clear them. Project-level
    files (`.claude/settings.local.json`, a workdir's `opencode.json`, …)
    remain project-specific and travel with the workdir.
- **Updating the agents**: the base image carries the versions — `sadbox update`
  (or `sadbox setup`) refreshes it for the next create or rebuild. In a running
  VM, the detail view's **Tools & apps** card checks the latest releases
  (Claude Code, omp, opencode and Bun) every few minutes, compares them with
  the installed versions, and offers an **Update** button (plus **Update all**
  when more than one is behind). The update runs in the VM; if it needs a host
  the proxy is not already letting through, the approval appears in the same
  card (and in the Network panel). The same commands are available in the
  terminal: `claude update`,
  `bun install -g @oh-my-pi/pi-coding-agent@latest`,
  `bun install -g opencode-ai@latest` and `bun upgrade`.
  `api.anthropic.com`, `claude.ai`, `downloads.claude.ai` and
  `registry.npmjs.org` are allowed by default.
- **Pinning base-image versions** (*Settings → Base image*): Claude Code, omp,
  opencode, Bun, Node.js and nvm each show the version in the current image and
  the latest upstream release. Leave a field empty for the latest release when
  the image is built (the LTS line for Node.js); nvm always names its own
  release. **Save versions** stores the pins and **Rebuild image** builds the
  image now — new VMs use it, while existing VMs keep their own copy until a
  **Rebuild**. **Apply pins to running VMs** installs the pinned agent tools in
  every running VM straight away (one at a time; Node.js and nvm need a Rebuild).
  Pins are part of the image's recipe, so creating a project after a change
  rebuilds the image first even if you did not press the button.
- **Agent history**: Claude's projects, file history and prompt history, omp's
  sessions and history, and opencode's database and snapshots live on this
  machine under `~/.sadbox/agents/history/<project id>/`, mounted into that
  project's VM only. A project's history survives its **Rebuild** and
  **Destroy**, but is never handed to another project — creating a new
  project under the same name starts with a fresh store. A VM created before
  history was mounted has its history copied out on its first rebuild; a VM
  created before history was keyed by project id keeps its old
  name-keyed store until that rebuild or destroy, when it moves to the id.
  On Linux the mount needs virtiofsd (see [Requirements](INSTALL.md#requirements));
  without it the history stays on the VM's disk and is copied out to the
  project's store before a rebuild or destroy, but a new VM starts without
  it. Stored history is listed on the Agents page with **Delete** (not while
  a live project has it mounted). Logins are never part of it.

### Git setup and sync-back

- **Git setup** (optional, at create or later from the project page): give a
  remote URL + access token and the project's `origin` is pointed there. The
  token becomes a **proxy vault item** the project is given — `GITHUB_TOKEN`
  bound to `github.com`, `api.github.com` and `uploads.github.com`;
  `GITLAB_TOKEN` to `gitlab.com`; `GIT_TOKEN` to any other remote's host —
  so the VM holds only its placeholder: git's credential helper signs in with
  it and the proxy swaps in the real token (and `gh` finds the placeholder in
  `GITHUB_TOKEN`). An item with the same name and value is reused; a new token
  updates the project's own item, or moves the project to a new one when the
  item is shared. Projects from before this had the token in the VM's
  `~/.git-credentials`: it moves to the vault, and the file is deleted, at the
  supervisor's next start (a stopped VM: when it starts).
- **Sync-back**: the guest records its workdir as a snapshot commit on a hidden
  ref (throwaway index — branch and working state untouched) → `git bundle`
  over exec stdout → fetched into a private repo whose work tree is the folder
  → `git checkout` there writes the changed files; a diffstat is returned to
  the UI.

### Project detail view

- **Detail view**: per project, live CPU %/memory/disk/network/process usage
  (from the VM backend — `container stats` on a Mac, Cloud Hypervisor's
  counters and the guest agent on Linux — plus in-guest probes), workdir size, tmux session/window
  counts and attached-terminal count, the branch the VM has checked out now
  and its dirty state (the projects list shows the live branch too; for a
  stopped VM it is the last one seen, kept in the database), and folder/remote
  info: where the workdir came from, whether it is a repository of its own
  (with a way to make it one), its origin, a connected folder, and the
  repositories cloned into it when it is not — plus the live **Network** panel
  (below). The summary row also has a
  **Base image** card: the image name, the versions of the tools baked into it
  (Node, npm, nvm, git, vim, ripgrep, jq, tmux) and the project's extra apt
  packages; these are display-only and refresh with the image (`sadbox update` /
  a Rebuild). A running VM's versions are probed from the VM; while it is
  stopped (or before that probe answers) the card shows the base image's own
  toolchain, so it is never blank. A **Resources** graph below the panels plots CPU, memory, disk and
  network bandwidth (RX + TX throughput) over **3 minutes, 15 minutes, 1 hour
  or 12 hours**. The 3-minute view samples about every 1.5 s while the page is
  open; longer ranges use samples the supervisor keeps for about 12 hours
  (taken every 30 s, plus the finer live points when the page is open) and are
  downsampled for drawing. Hovering a chart shows the value and time at that
  point. The **Tools & apps** card below it has two sections: the agent tools
  (Claude Code, omp, opencode and Bun), checked against their latest releases
  with an **Update** button, and a **↻ Refresh** that re-probes the VM and
  re-checks every latest release; and the optional apps that can be added,
  updated and removed.
  **Agent Sessions (N)** opens this project's conversation list (Claude Code,
  omp, opencode) in a dialog, with each one's last use and working directory;
  **Open** starts the VM first if it is stopped, then opens the conversation,
  and **Delete** removes it from the project's store (conversation only, not
  the project's whole history).
  If workspace restore already resumed it in its old pane, that pane is
  selected instead of starting a second instance; otherwise it gets a new tmux
  window. This and the workspace restore under
  [Terminal and editor](#terminal-and-editor) are the first three phases of
  [research/19](research/19-session-restore.md); only the optional Linux
  snapshot remains.
  The buttons along the top are **Terminal**, **Editor**, **Sync ▾** (once a folder
  is connected: *Pull to local* and *Push to VM*), **Power ▾** (*Stop* or
  *Restart* while running; **Start** when stopped) and **Manage ▾**
  (*Rebuild…* and *Destroy…*, each asking for confirmation). **Vault…** sits in
  the **Access** card next to named routes, port forwards and links. The project
  cards on the list carry only **Details**, **Terminal** and **Editor**.
  **Stop** (solid red) shuts the VM down and keeps its disk — files,
  installed packages and logins — while agents and terminals in it end;
  **Start** (blue) boots it again and, with workspace restore on (Settings),
  recreates the tmux windows, panes and working directories it had; with agent
  resume on, each agent's conversation opens in its restored pane. **Restart**
  stops and boots it again in one step (the disk is kept, so a restart does not
  wait for a workdir copy).
  **Change…** next to Memory or CPUs gives
  that one VM more (or less) memory or more/fewer vCPUs: a running VM is shut
  down and booted again with the new size, so agents and terminals in it end,
  while its files, installed packages and logins stay.
  A **Rebuild** action destroys the VM and recreates it from the
  project's original source (local folder re-copied at its current HEAD, or the
  git remote re-cloned), keeping the project's vault access, network rules,
  agent history and logins. The old VM's **workdir is copied to this machine
  first** (`~/.sadbox/backups/projects/<project-id>/`, the newest `SADBOX_BACKUP_KEEP`
  kept), so unsynced work is recoverable rather than lost; if that copy cannot
  be made the rebuild stops instead of destroying it, and only a second,
  explicit confirmation goes ahead without it. That matters most for a project
  created **empty**, which has no source to re-create anything from: a rebuild
  starts it empty again. **Destroy** takes the same copy first, and a **Stop**
  takes one too when the workdir changed since the last copy — which is how
  work done outside an agent (a `sed`, a `rm`, a script) is covered at all.
  The detail view's **Checkpoint timeline** shows those copies in order, with
  when and why each was made (`Manual checkpoint`, `Before rebuild`,
  `Before destroy`, `Before restore`, `Before stop`, `Automatic snapshot`, or
  `Earlier backup` for pre-timeline archives), its size and its label. Use
  **+ Checkpoint** to copy the workdir now (optionally with a name), **Label**
  to rename one, **Pin** to keep it out of automatic cleanup, **Restore** to
  write it back over the workdir (files it does not hold are left alone — the
  work it replaced is kept as a new `Before restore` checkpoint first), and
  **Delete** to remove an unwanted copy. Retention keeps every pinned
  checkpoint plus the newest `SADBOX_BACKUP_KEEP` unpinned ones. Restore
  checks the archive before unpacking: absolute or parent-traversal paths,
  escaping symlinks/hard links, special files and unsupported sparse metadata
  are refused. A project
  that keeps **running** is covered too: every `SADBOX_BACKUP_EVERY_MIN`
  minutes (60) its workdir is copied if anything in it changed. The
  supervisor's **own database** gets the same treatment — `VACUUM INTO` at boot
  and every `SADBOX_DB_BACKUP_HOURS` (24) to `<data dir>/backups/db/`, the
  newest `SADBOX_DB_BACKUP_KEEP` (7) kept — so a bad migration or a corrupt
  file does not take projects, vault items and rules with it (`sadbox doctor`
  shows the last one). Rebuild uses the
  **current** base image, so a project created before a tool was baked in (e.g.
  opencode) picks it up on rebuild.


### Network proxy and isolation

- **Network proxy** (egress control): every VM routes its HTTP(S) through the
  supervisor. The proxy MITM-terminates TLS with a per-supervisor CA that each
  VM trusts (installed into the guest trust store + `NODE_EXTRA_CA_CERTS` at
  create), so it sees full URLs, headers, and bodies. It is **block-by-default**:
  a request with no matching rule is *held* while the detail view prompts for
  approval — **Allow once / 1m / 5m / 30m / 60m / forever**, or **Block**.
  The agents' own hosts — `api.anthropic.com`, `claude.ai`,
  `downloads.claude.ai` and the npm registry (`registry.npmjs.org`, for omp
  and opencode) — are allowed without a rule (a block rule still stops them).
  Timed
  and forever answers persist as rules so the host isn't re-prompted. Paths are
  canonicalized once (percent-decoding and dot segments resolved) before rules
  and vault bindings match them, and the same canonical path is forwarded
  upstream; malformed paths get a 400. Rules
  (allow/block by host `*.example.com`/`*`, optional path glob + method) and
  header rewrites (set/remove on request or response) are **global** (all VMs)
  or **per-project**. A request `set` value can be a literal or drawn from a
  **vault item** (one the project may use) over HTTPS — so a real token can be
  injected per-host (e.g. `Authorization` for `api.anthropic.com`) while never
  living inside the VM; a plain-HTTP request with a secret-backed rule is refused,
  and a response rule may only set a literal. The
  detail view's **Network** panel streams activity live over SSE, in tabs:
  **Activity** (grouped by host — requests, results, which rule lets it through,
  vault items used, one-click allow/block; or every request, filterable),
  **Rules** (this project's and all projects', each movable to the other side
  in one click; expired timed rules folded away) and **Header rules**. An
  **Internet on/off** switch in the panel's header cuts the VM off completely:
  every request and CONNECT is refused before rules, approvals or vault items are
  looked at, held approvals are denied, and it stays off across restarts.
  Every request is also **stored** (SQLite `net_requests`, written in 1-second
  batches) and kept for **7 days** — `SADBOX_NET_LOG_DAYS` keeps it longer,
  never shorter; older rows are pruned at startup and hourly. Activity's by-host
  view can span the last 24 hours or 7 days, "All requests" pages back through
  it, and the live view refills from it after a restart. Stored: method, host,
  path, status, decision, sizes, timing, and the *names* of vault items used — no
  headers or bodies, and never a secret value. Wiring: guest tools honor
  `HTTP(S)_PROXY` → `net` proxy on the host catches `CONNECT`, MITMs via a
  per-host `https` server, filters/rewrites, forwards upstream, logs.
  **Isolated, not advisory:** a VM has **no network interface at all** — only
  its own loopback. It cannot reach the internet, this machine, your LAN or
  another VM, whatever runs in it and as whichever user (root included); there
  is nothing to route around. This is the design, not a guarantee — see
  [Known limitations](LIMITATIONS.md) for where it does not hold. Its
  single way out is a private socket to the proxy: a small relay on the VM's
  loopback (what `HTTP(S)_PROXY` points at) hands each connection to one the
  supervisor has dialed in, so the proxy always knows exactly which project is
  asking. The proxy then decides everything:
  - **the internet** — by your rules and approvals, as above;
  - **this machine** (loopback or any of its addresses) — only with an allow
    rule that names exactly that host; `*` and `*.suffix` do not count, and
    loopback plus sadbox's own ports stay closed. This is what lets a VM reach
    a service such as git that the host itself publishes through Caddy;
  - **your LAN** (private and link-local ranges) — only with a rule or approval
    that names that host; a catch-all `*` rule does not cover it.

  Destinations are judged by the address they resolve to, and the connection
  is made to that same address, so a hostname cannot be used to dodge this.
  Only HTTP(S) leaves a VM — no DNS, SSH or other protocols (use `https://`
  git remotes). A VM that cannot be wired to the proxy fails to create. The
  supervisor's own setup traffic (cloning the repo, extra apt packages and
  optional apps) goes
  through the proxy too, is logged, and skips the prompt only while setup
  runs. If the supervisor restarts, running VMs wait and carry on; if the
  relay in a VM dies, it is restarted within about half a minute. On a Mac,
  projects created before this still sit on Apple's NAT network with direct
  internet — the detail view marks them **not isolated** — until you
  **Rebuild** them, and `SADBOX_NETWORK=default` opts new projects out. Linux
  VMs are always isolated: the KVM driver has no VM networks to opt into.

### Port forwards, named routes and project links

On a project's detail view these are three tabs of one **Access** card:
**Named routes**, **Port forwards** and **Links**.

- **Named routes** (inbound HTTP): give a port in the VM a name and open it at
  `<name>.<SADBOX_ROUTE_DOMAIN>` — for example `sample.sadbox.internal.example.com`
  — with no extra host port. One listener (loopback `127.0.0.1:7072`) serves
  every name; Caddy routes the wildcard to it. The app runs at `/` on its own
  origin, so it needs no base-path configuration and never sees the web UI's
  session cookie. Set `SADBOX_ROUTE_DOMAIN` (e.g. `sadbox.internal.example.com`)
  and route `*.<domain>` to `127.0.0.1:7072`; without it the feature is off and
  no port is opened. A route is **🔒 sign-in** (the default) or **🔓 anyone**,
  exactly like a forward, and `/__sadbox/auth` is sadbox's path, not the app's.
  Names are DNS labels; `sadbox`, `www`, `api`, `admin` and a few others are
  reserved. HTTP and WebSockets only (a database or SSH still uses a port
  forward). A Vite dev server in the VM is told the whole route domain through
  `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` (in the project's `~/.sadbox/net.env`),
  so `<name>.<domain>` is accepted without editing `vite.config.js`; a dev
  server that was already running needs a restart from a shell that has read
  `~/.sadbox/net.env` (a new terminal tab, or `source ~/.sadbox/net.env`).
  A **path** form (`sadbox.example.com/sample`) is deliberately not offered:
  it breaks root-absolute URLs in normal apps and would put the app on the
  UI's origin, where it could call sadbox's API with your session — see
  [`docs/research/17-named-routes.md`](research/17-named-routes.md).
- **Port forwards** (inbound): on the detail view, map a port on the supervisor
  host to a port inside the VM (e.g. host `8080` → VM `8000`) and open the app
  the agent is running at `<supervisor-host>:8080`. Since a VM has no network
  address, each connection is carried into the VM by the supervisor and
  connected to the VM's own loopback — so it reaches whatever listens on that
  port, bound to `127.0.0.1` or `0.0.0.0` alike, for HTTP, WebSockets or any
  other TCP. The connection goes through one long-lived guest relay (over the
  guest agent, so no process is started per request; a VM from an image without
  the agent falls back to `container exec`). Forwards persist across supervisor
  restarts and rebuilds and are removed with the project. They listen on all
  interfaces of the host, so a forward is reachable on the **same domain as the
  web UI** with just the port changed (`http://sadbox.internal.example.com:8080`),
  even when the UI itself is on localhost behind a reverse proxy. Set
  `SADBOX_FORWARD_HOST=localhost` to keep forwards on this machine only. A
  forward is one of two kinds:
  - **🔒 sign-in** (the default): HTTP, for a browser signed in to sadbox
    only. Open it from its link on the detail view: the UI hands your browser
    a one-time ticket, which the forward trades for a cookie good for that
    port alone, ending when you sign out of sadbox (or the password changes).
    A page loaded without one is sent to the UI to get it (signing in first if
    need be); other requests get 401, WebSockets included. Existing WebSockets
    are re-checked and closed when the pass, route access or UI session ends.
    sadbox's own
    cookies are removed from every request before it reaches the app, and the
    app cannot set them. The path `/__sadbox/auth` is sadbox's, not the app's.
  - **🔓 anyone**: raw TCP for anyone who can reach the host — for a database
    or another non-HTTP server, or an API that another forward's browser code
    calls (a `fetch` from one port to another sends no cookies). Click the
    lock on a forward to switch it.
  Either way the port is **plain HTTP/TCP**: a forward has no certificate of
  its own, so its link says `http://…` even when the UI is on `https://…`
  (`SADBOX_FORWARD_SCHEME`). A browser on an https UI is allowed to follow that
  as a top-level navigation, but nothing on the https page can `fetch` it
  (mixed content), and a client with HSTS or "always use HTTPS" upgrades it and
  fails. For TLS to an HTTP app, use a **named route** — it has a hostname of
  its own and the wildcard certificate already covers it. A forward can be put
  behind TLS too, at the price of one Caddy block per port
  ([`packaging/caddy/Caddyfile.example`](../packaging/caddy/Caddyfile.example),
  Option C).
- **Project links** (VM to VM): VMs cannot reach each other or the host, so
  one project calling another — a UI's server-side code calling an API in
  another VM — needs a link. On the calling project's detail view, under
  **Access → Links**, pick the target project and **one port**. From
  inside the calling VM the target is then
  `http://<target-name>.sadbox.internal:<port>/…`; for example, a UI project
  linked to `api` on 3000 uses `API_URL=http://api.sadbox.internal:3000`.
  - The request goes through the calling VM's proxy, which checks for a link
    naming exactly that project and port, then carries the connection into the
    target VM (as a port forward does) onto its own loopback (as a port forward
    does). The host's network and the host's own ports are never involved, and
    the target needs no port forward.
  - The target app sees an ordinary local caller (`Host: localhost:<port>`,
    with the name used in `X-Forwarded-Host`), so it can listen on
    `127.0.0.1`.
  - Anything else is refused with 403: another port, another project, the
    reverse direction (a link is one-way), or a caller with no link. Every
    attempt, allowed or refused, appears in the caller's live network log.
  - Links are listed on both projects (**Can be reached from** on the target),
    can be removed from either end, and are deleted with either project;
    removing a link closes its open tunnels.
  - It works for clients that use the proxy (`HTTP_PROXY`): curl, Bun and
    Node `fetch`, axios, Vite's dev-server proxy, Next.js server code.
    `https://` and other `CONNECT` clients get a raw tunnel to that one port.
    Clients that ignore the proxy — database drivers, raw TCP — cannot use a
    link.
  - If the UI's **browser** code calls the API, the request comes from your
    browser on the host, not from the VM: give the API a port forward open
    to anyone and point the UI at that (e.g. `http://localhost:3000`). No
    link needed.

