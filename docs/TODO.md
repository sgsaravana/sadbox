# TODO

What's left after **v0.9.10** (2026-12-27).

That line is the only thing a release rewrites here (`scripts/set-version.sh`,
run by `release.yml`); the summary below is written by hand when it changes.

What is on `main` so far: macOS and Linux/KVM (v0.5.0), Intel Macs, Windows
11/WSL 2 (v0.6.0), vaults, the credential proxy, agent logins/history, network
controls, named routes, self-update, the performance Phase 1–3 work (Q-01–Q-10,
S-01–S-06, A-01, A-02, A-04, the cheap half of A-03), the Homebrew tap, the
mobile terminal, attaching a remote or a folder to an empty workdir, forward
links that follow their listener's scheme, workdir backups with a labeled
**Checkpoint timeline**, pinning and restore, a copy on every stop, the guest
knowing its project name, and workdir and
database copies on a timer. The sections below are ordered most useful first.

## Verify before the next release

- [ ] **Try it by hand on a real Linux machine with KVM.** CI covers the API
      and the terminal, but not a person using it in a browser.
  - [ ] `curl -fsSL https://raw.githubusercontent.com/sgsaravana/sadbox/main/install.sh | sh`
  - [ ] `sadbox setup`, then `sadbox service install`
  - [ ] create a project, run `claude` in the browser terminal, approve its
        network requests
  - [ ] open a port forward and a named route; sync changes back to the host
  - [ ] use the terminal from a phone: swipe up and down to reach earlier
        output (tmux copy mode), and the key row sends ^C, Tab and the arrows
  - [ ] reboot: the service comes back and the project starts
  - [ ] the same with docker compose (`docker compose run --rm sadbox sadbox setup`, `up -d`)
- [ ] **Run the Windows 11/WSL 2 acceptance checklist.** The beta merged and
      v0.6.0 shipped, but §5 in
      [`windows-wsl2-beta.md`](windows-wsl2-beta.md) has no recorded result in
      the repo. Run it against the current v0.6.x build; fix blockers before
      calling Windows supported rather than beta.
- [ ] **Run the outbound WebSocket path on a real VM.** With WebSockets on by
      default in **Settings → Features** (`SADBOX_WS_EGRESS=0/1` veto/force):
      grant WebSockets for a project, add a `ws` rule for a realtime echo, open
      it from the VM, send a frame, then revoke the rule or let the grant expire
      and see the socket close. Check the Network panel's grant/socket list and
      `sadbox doctor`.
- [ ] **Spike D round 2 (real tokens).** The credential proxy is built; the
      remaining verification is real short-lived tokens and a real Claude
      `/login` + refresh through the proxy. Procedure:
      [`spikes/d-credential-proxy/`](../spikes/d-credential-proxy/README.md#vm-experiments-round-2-real-tokens).
- [x] **CI for the vz driver.** `.github/workflows/vz.yml`: an Ubuntu job runs
      `sadbox setup` (the kvm store and the vz one come from the same
      `diskimages.ts`) and builds `images/kernel`, packs both in the layout the
      driver expects (~1 GB, gzipped) and hands them to a `macos-26-intel` job
      that runs `vz.it.test.ts` on a real VM. `scripts/fetch-vfkit.ts` fetches
      the pinned vfkit from the version and checksum in the driver. Weekly, on
      demand, and on changes to the driver, the guest agent or the images. The
      label can be `macos-15-intel` if `macos-26-intel` is not offered.
- [ ] **Test agent history directly.** Add a check to `test/e2e-linux.ts`:
      history written in the VM appears on the host under the project's id, and
      a new project with the same name does **not** get it. Today the compose
      run only shows the mounts
      succeed (`sharedMount` is off on the native CI runner: uid 1001, and
      Ubuntu's virtiofsd can't translate ids).
- [ ] **One contract suite for all three drivers** (`container`, `kvm`, `vz`)
      instead of separate tests.
- [ ] **The guest relay on a real VM.** A 100-asset page and an HMR socket
      through a forward should spawn no guest processes after warm-up (with
      `SADBOX_PERF=1`, `/api/perf` shows no `driver.*.stream` calls for them);
      check the same for a named route and a link, and that
      `SADBOX_PERSISTENT_RELAY=0` still uses the `exec` bridge.
- [ ] **arm64 Linux.** Builds already, untested: GitHub's arm64 runners have no
      `/dev/kvm`. Needs a Graviton `.metal` instance or similar.

## Performance pass

The measurements, a file:line index and the ordered task list are in
[`PERFORMANCE-IMPROVEMENT-PLAN.md`](PERFORMANCE-IMPROVEMENT-PLAN.md) and
[`research/18-performance-deep-dive.md`](research/18-performance-deep-dive.md).
Phase 0, Phase 1 and Phase 2's copy/push and editor work are on `main`.

- [x] **Phase 0 — measure first.** Dev-only counters behind `SADBOX_PERF=1`,
      reported at `/api/perf`: per endpoint, per driver operation, and the
      proxy's DNS/cache/decrypt counts.
- [x] **Phase 1 — quick wins.**
  - [x] Cached guest probe (`SADBOX_PROBE_TTL_MS`), `?refresh=1`, invalidated
        after commits/branches/syncs/pushes/app changes; the 1 s UI retry is
        now 10 s.
  - [x] Branch TTL 30 s (`SADBOX_BRANCH_TTL_MS`), batched git-token lookups,
        shared `driver.list()`.
  - [x] Stats sampling floor (`SADBOX_STATS_MIN_MS`), cached `inspect`, the
        resource poll reuses the probe's `df`.
  - [x] `vm-warn` polls `/resources`, not the heavy `/details`.
  - [x] Hidden tabs stop polling; `/api/projects` and `/api/net/pending` are
        shared for 2 s; nav badges update from the network stream.
  - [x] Static assets: `ETag` + `304`, gzip, cache headers.
  - [x] SQLite `synchronous=NORMAL`, `busy_timeout`, batched event-log
        writes, `events` index/retention (`SADBOX_EVENTS_DAYS`), missing
        indexes, one settings transaction.
  - [x] Vault list: 3N queries → a fixed number; access/bindings/grants
        fetched in bulk.
  - [x] Proxy: short-lived rule/credential-metadata/binding caches with
        immediate invalidation, DNS cache with check-and-connect on the same
        address, rules evaluated before DNS, single-flight IP map,
        `ownAddresses` cache.
  - [x] Proxy TLS: persisted leaf certs reused, pre-mint for known hosts,
        capped cert/listener caches, ctx keyed by socket, upstream
        keep-alive with one retry.
- [x] **Phase 1 leftovers.** Ace is deferred on the editor page: the four
      `/vendor/ace/*` scripts load with `defer` and the editor script runs on
      `DOMContentLoaded` (deferred scripts run first), so the page paints before
      ~500 KB of editor arrives. The startup DDL is `createSchema()` in
      `src/db.ts`, applied once in one transaction and recorded in
      `PRAGMA user_version` (`SCHEMA_VERSION`); later starts pay one PRAGMA read.
      Old databases (including the workers-era rename and FK repair, which need
      `foreign_keys=OFF` and so stay outside the transaction) are brought
      forward on first open.
- [x] **Phase 2 — copy and push (S-02).** The source archive streams into the
      guest (no whole-repo buffer); push compares size/mtime first and hashes
      only candidates, then streams the copy. `.sadboxignore` and plain-folder
      `.gitignore`/build-output excludes are applied to every create, rebuild
      and push.
- [x] **Phase 2 — editor (S-01).** Status poll 5 s → 12 s (and on focus);
      ignored files are opt-in; `/file/head` is fetched for the active tab
      only; the tree reloads only folders whose entries changed; quick-open
      caches its index for 10 s; a forced save skips the pre-write hash.
- [x] **Phase 2 — provisioning, loops, UI, agent (S-03–S-06), v0.6.18.**
  - [x] **S-03 batching.** One root + one agent script for workdir/history
        ownership, links, shell hooks and git identity; one guest script for
        CA + guest tools + relay + net.env; one apt update and at most two
        installs for extras and optional apps; concurrent mount replay;
        cached history sizes; one-ping start readiness on KVM/vz.
  - [x] **S-04 loops.** Login capture every 5 min (cheap stat first, 3 at a
        time, also on start); VM toolchain probe asks only for the four
        in-place tools and merges the rest; the sampler is jittered, capped,
        skips recent samples and starts 5 s after boot.
  - [x] **S-05 UI.** Panels only re-assigned when their HTML changed; stale
        poll guard; activity rebuilds at most every 250 ms, debounced filter,
        bounded paging/window; rAF and per-canvas chart hover; batched create
        logs; approval timer only while waiting; terminal scrollback,
        `ResizeObserver`, `bufferedAmount` cap.
  - [x] **S-06 agent.** Chunk-list `readFrames`, socket on a timed-out
        request closed, `waitForAgent` backoff, Go user cache + pump pool,
        async vz `ps`, host-git timeout, virtiofsd killed on a failed boot.
- [ ] **Phase 2 leftovers (optional).**
  - [ ] One virtiofs share for the history store instead of one per spot
        (blocked by Claude's `O_NOFOLLOW` on `history.jsonl`; would need
        exact bind mounts inside the guest).
  - [ ] Ace editor worker + optional `addon-webgl` (needs the Ace worker
        scripts embedded, about 3 MB).
  - [ ] Incremental append to the activity table instead of a throttled
        rebuild.
- [x] **Phase 3 — A-01, the fast guest agent on Apple silicon (v0.7.0).** The
      Go agent runs in the macOS base image and every exec, stdin, byte
      capture, stream, PTY and stats call goes over a published socket instead
      of `container exec` (p50 0.9 ms vs 72.8 ms in the spike). The macOS image
      carries `/etc/sadbox/image.json` so commands run as `agent`, the fast
      path is on by default, `SADBOX_FAST_EXEC=0` forces the CLI, and images
      without the agent fall back per call.
- [x] **Phase 3 — A-02, the persistent guest relay.** One root-owned
      `bridge.js` per VM listens on a unix socket the host reaches through the
      agent's `connect`; the host sends the port on the first line and the
      relay dials the VM's loopback (IPv4, then IPv6) and splices. Forwards,
      named routes and links share it, so a page load no longer starts a guest
      process per connection; `Connection: close` on links is unchanged (one
      carrier is one connection). The old `exec` bridge stays for VMs from
      images without the agent and behind `SADBOX_PERSISTENT_RELAY=0`;
      `SADBOX_PERSISTENT_RELAY_MAX` caps concurrent carriers (256). The relay
      is started at create/start and lazily on first use.
- [ ] **A-02 follow-ups.**
  - [ ] No idle carrier pool: each carrier carries one connection and there is
        no multiplexing, so a pool could only hide a sub-millisecond dial. If
        per-connection agent dials ever show up in a profile, add one with a
        header timeout that matches its idle lifetime.
  - [ ] A relay left running from a previous supervisor version is reused
        as-is (the protocol is unchanged by design). If the header ever
        changes, restart the relay at start or version the handshake.
- [ ] **Phase 3 — A-03, disk and image costs (partly done).**
  - [x] `recipeHash()` is computed once per process; the `container` driver
        remembers `image inspect`'s label for 60 s and drops it on a build;
        `diskMeta` is cached by `meta.json`'s mtime (`driver/diskimages.ts`).
  - [x] The base and disk recipes use BuildKit cache mounts for apt and the Go
        module cache, so a rebuild after adding a tool reuses the downloads.
  - [x] `/api/perf` reports `disk.clone` (ms) and whether a clone was a reflink
        or a full copy (`disk.clone.reflink` / `.copy`).
  - [ ] **Faster create on ext4 — the qcow2 overlay does not work.** The
        experiment ran on a real KVM runner (the `qcow2-spike` workflow, which
        stays for the next Cloud Hypervisor): CH **v54 rejects a qcow2 disk with
        a backing file** — `Unsupported feature` / `Maximum disk nesting depth
        exceeded` when it opens the overlay — so the overlay path is kept behind
        `SADBOX_KVM_OVERLAY=qcow2` (needs `qemu-img`) as groundwork, not as a
        default. The options left, in order of promise: CH snapshot/restore of a
        booted VM (near-instant create, and v54 supports it for raw disks); a
        filesystem with reflink (btrfs/xfs) as the documented recommendation
        (done: `sadbox doctor` / `setup` report the mode and INSTALL explains
        the data-dir choice); or host-level device-mapper snapshots, which need
        root. CH snapshot/restore remains open. The vz driver boots raw only,
        so it stays copy-based either way.
- [x] **Phase 3 — A-04, push telemetry.** One SSE stream per open project
      (`/api/projects/:id/live`): a resources sample on connect and every
      `SADBOX_STATS_MIN_MS` while someone listens, plus state changes the moment
      they happen (`publishState` from the core state updates). With the stream
      connected the detail view makes no periodic state/resources requests —
      the 1.5 s
      resources timer and the 4 s details timer are off — falls back to a 30 s
      poll if the stream cannot open, and closes the stream while the tab is
      hidden. `/resources` and `/details` remain for explicit loads.
- [ ] **Phase 3 — A-05, proxy data plane on a worker (conditional).** Not
      built: nothing shows the single loop is hot at the expected peak.
      `/api/perf` now reports `self.cpuPercentOfOneCore` and `self.rssBytes`;
      with `SADBOX_PERF=1`, watch it while the VMs are busiest. Over ~60 % of a
      core is the plan's trigger; only then is a Worker (its own read-only
      SQLite connection, message-passed approvals and logging) worth it.

## Named routes

Built and on `main` (host-based routes):

- [x] **Host routes** `<name>.<SADBOX_ROUTE_DOMAIN>` → a VM port. One listener
      (`SADBOX_ROUTES_PORT`, loopback 7072), sign-in/open passes, WebSockets,
      the **Named routes** panel, API, tests and docs.
- [x] **Vite host check.** Route creation/provisioning puts the route domain in
      the VM's `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`, so a Vite dev server
      answers on `<name>.<domain>` without a `vite.config.js` edit.
- [x] **Forward links behind TLS.** `/forwards/:id/open` builds the browser's
      link, and a forward's own listener is plain HTTP — it has no certificate.
      `SADBOX_FORWARD_SCHEME` now decides the scheme: `http` (the default, and
      what the listener actually serves, so the link works from an https UI as a
      top-level navigation), `auto` (follow the UI's `X-Forwarded-Proto`, for a
      proxy that terminates TLS for the forward ports too) or `https`. The UI
      sends *both* kinds of forward through that endpoint now, so an open
      forward no longer builds `http://<host>:<port>` in the browser. The
      reverse-proxy recipe (one block per port, `SADBOX_FORWARD_HOST=127.0.0.1`)
      is Option C in [`packaging/caddy/Caddyfile.example`](../packaging/caddy/Caddyfile.example);
      a named route stays the simpler way to TLS for an HTTP app.
- [ ] **Decide the public shape.** Add `SADBOX_ROUTE_DOMAIN` and a wildcard
      DNS record + certificate; add the Caddy block from
      [`packaging/caddy/Caddyfile.example`](../packaging/caddy/Caddyfile.example).
      Without this the feature stays off and opens no port.
- [ ] **Path form — deliberately not built.** `sadbox.domain.com/sample`
      breaks root-absolute URLs and puts the app on the UI's origin (it can
      call sadbox's API with your session). If wanted later, put path routes on
      a separate app host and require a matching base path: see
      [`research/17-named-routes.md`](research/17-named-routes.md) §8.

## Self-update

- [x] `sadbox update` / `sadbox upgrade` for install-script and downloaded
      binaries: GitHub release check, `SHA256SUMS` verification, atomic binary
      replacement, optional systemd/launchd restart. Flags: `--check`,
      `--prerelease`, `--version`, `--no-restart`, `--force`.
- [x] Homebrew, docker and source checkouts are recognised and get their own
      update instructions instead of having the binary replaced.
- [x] Windows launcher passes `update` through to the supervisor inside WSL.
- [x] **Homebrew tap (v0.7.3).** The release workflow publishes
      `packaging/homebrew/sadbox.rb` to `sgsaravana/homebrew-tap` with
      `scripts/publish-tap.sh` after `set-formula.sh`; the tap is live and
      `brew install sgsaravana/tap/sadbox` works. `TAP_TOKEN` expires around
      **early February 2027**: rotate it before then, since a release with it
      unset skips publishing the tap (the release log says so).

## Never lose a workdir

- [x] **A rebuild or a destroy copies the workdir out first.** `core/backups.ts`
      streams `tar -cf - .` from the workdir to
      `<data dir>/backups/projects/<project-id>/<iso>.tar` (never buffered in the
      supervisor), keeps the newest `SADBOX_BACKUP_KEEP` (3), and both actions
      refuse to go on when that copy fails — a second, explicit confirmation
      (`force`) is the only way past it. The detail view shows how many are kept
      and where they are. Empty projects benefit most: they have no source to
      re-create anything from.
- [x] **`sadbox update` no longer tells people to rebuild.** It says new
      projects use the new image and that a rebuild replaces the VM's disk
      (copied out first) — the old line was what emptied an empty VM on
      2026-12-01.
- [x] **Restore from the UI.** The **Checkpoint timeline** has **Restore**:
      it streams the chosen tar into the workdir (`tar -xf - -C` over
      `execWithStdin`, so it never touches a host temp folder), leaves files the
      backup does not hold, and copies the work it is about to replace out first
      — so a restore can be undone too. API: `GET/POST …/checkpoints`,
      `PATCH/DELETE …/checkpoints/:file`, `POST …/checkpoints/:file/restore`.
- [x] **A copy on the way in, too.** A stop copies the workdir when anything in
      it is newer than the last copy (a marker file in the guest, since
      `find -newermt @epoch` is not portable). That covers a `sed`, a `rm` or a
      bad script, which no agent journal sees.
- [x] **Checkpoint timeline.** Backups carry a label, trigger (`manual`,
      `before-rebuild`, `before-destroy`, `before-restore`, `stop`, `periodic`,
      or `legacy` for old archives) and pin flag; the project page shows them
      in order with create/label/pin/restore/delete actions. Pinned checkpoints
      are outside `SADBOX_BACKUP_KEEP` retention.
- [x] **A snapshot while running.** Every `SADBOX_BACKUP_EVERY_MIN` (60) each
      running project's workdir is copied if anything in it is newer than its
      last copy — same per-project marker as a stop, so an unchanged project
      costs one `find`. A pass never overlaps itself, and a project already
      being copied (a stop racing it) is left to that copy.
- [x] **The supervisor's own database.** `VACUUM INTO` a copy at boot and every
      `SADBOX_DB_BACKUP_HOURS` (24) into `<data dir>/backups/db/`, keeping
      `SADBOX_DB_BACKUP_KEEP` (7). Not Litestream: no streaming, but no extra
      dependency either, and a consistent copy of a live WAL database.

## Kubernetes (EKS)

One pod per instance. The design is [research/20](research/20-eks.md); the
manifests are [`packaging/eks`](../packaging/eks/README.md); the de-risk harness
is [`spikes/i-eks`](../spikes/i-eks/README.md). Merged in #117.

- [x] **Phase 0 harness.** A KVM-check DaemonSet, EBS and instance-store Jobs
      that clone, boot and `fio` a 2 GiB disk, and the same run on a GitHub KVM
      runner (`.github/workflows/spike-i.yml`) as a non-nested baseline.
- [x] **Phase 1 packaging.** StatefulSet (device-plugin and privileged
      variants), PVC, Service, UI and wildcard-routes Ingresses, egress
      NetworkPolicy, prebuilt-disk Job, graceful SIGTERM stop
      (`SADBOX_STOP_VMS_ON_EXIT`), `/api/health` readiness.
- [x] **Releases publish the base disk.** `.github/workflows/base-disk.yml`
      builds it from the tag and pushes
      `ghcr.io/<owner>/sadbox-base:<tag>-amd64` with
      `scripts/push-base-disk.sh`, which pulls it back to verify the round trip.
- [x] **Releases publish the supervisor image.** `.github/workflows/image.yml`
      builds `linux/amd64` and `linux/arm64` natively (no QEMU) and combines
      them into `ghcr.io/<owner>/sadbox:<tag>`.
- [x] **Helm chart and installation guide.** `packaging/eks/chart` renders the
      same objects as the manifests, with existing volume/Secret/TLS support
      and a first-install disk Job guarded by `replicaCount: 0` (the volume is
      `ReadWriteOnce`). `packaging/eks/README.md` covers manifests, Helm and a
      GitOps split.
- [x] **The EKS prerequisites are documented.** A nested-virt launch template
      and managed node group, the EBS CSI add-on with a `gp3` StorageClass
      (`k8s/storageclass-gp3.yaml`), a KVM check DaemonSet
      (`k8s/kvm-check.yaml`), and an AWS Load Balancer Controller values
      overlay (`chart/values.alb.example.yaml`).
- [x] **Chart CI.** `.github/workflows/helm.yml` lints, renders every documented
      shape (default, ALB, privileged, bootstrap, GitOps) and asserts the
      guards.
- [ ] **Exercise the chart on a cluster.** The two-phase first install, an
      existing claim, the Argo CD/Flux rendering and the ALB path are untested
      against a real cluster.
- [ ] **Publish the arm64 disk too.** The image already has an arm64 platform,
      but the release disk is amd64-only until a disk-only setup path exists
      (see below).
- [ ] **Run Phase 0 on a real KVM node.** Nested-virt C8i and metal; record the
      clone/boot/fio numbers and confirm the EKS AMI's kernel exposes KVM.
- [ ] **Run Phase 1 end to end.** Install, create a project, terminal, a named
      route, the sign-in cookie behind the Ingress, a workspace push, and an
      upgrade/drain to exercise the graceful stop.
- [ ] **arm64 disk artifact.** Needs an arm64 host with `/dev/kvm` (metal);
      GitHub's arm64 runners have none, so the release workflow is amd64-only.
- [ ] **Record the disk's architecture in `meta.json`** and refuse a mismatched
      one at create, so a wrong `BASE_DISK_ARTIFACT` fails with a sentence
      rather than a boot that goes nowhere.
- [ ] **Non-root pod.** uid 1000 needs the device plugin's `/dev/kvm`
      permission and volume ownership; virtiofsd then maps ids itself.
- [x] **Ops:** Prometheus `/metrics` (bearer token, project/resource gauges),
      EKS ServiceMonitor/Secret hooks, volume-snapshot example, and a
      `SADBOX_MASTER_KEY`/Secret path for the vault KEK (KMS via External
      Secrets/CSI). See [`packaging/eks/README.md`](../packaging/eks/README.md).

## Feature backlog

- [ ] **Session restore** — return to the agent workspace after a VM restart
      ([research/19](research/19-session-restore.md)).
  - [x] **History keyed by project id.** A store is `agents/history/<id>` and
        carries a marker naming its project; a new project of the same name
        never inherits it. Pre-v0.9 name-keyed stores move to the id on their
        next Rebuild or Destroy. Done on `feature/agent-session-restore`.
  - [x] **Session index + picker.** `GET /api/projects/:id/sessions` reads
        Claude/omp/opencode stores read-only; the *Agent sessions* card links
        to a terminal that resumes the conversation (starting the VM first if
        stopped). Built 2026-12-06 on `feature/agent-session-restore`.
  - [x] **Workspace capture + restore.** tmux windows/panes/cwd captured every
        ~30 s and before stop; on start the layout is recreated (agent panes
        return as shells in their old cwd). Built 2026-12-06; *Settings →
        Restore each VM's terminal workspace* (default on).
  - [x] **Auto-resume on start.** With *Resume the agents in their restored
        panes* on (default), each restored agent pane runs its resume command;
        the picker selects that pane instead of opening a second instance.
        Built 2026-12-07.
  - [ ] **CH snapshot spike (Linux only).** Pause/snapshot/restore for true
        suspend; settle virtiofsd and vsock reconnect first (2–3 days spike,
        then a separate decision).
- [x] **Outbound WebSockets through the proxy.** `wss://` only, through the same
      classification as HTTPS: a protocol-scoped rule per host, a per-project
      grant (1 h cap), and continuous authorization (a socket is re-checked every
      second and closed on rule delete/expiry, grant expiry/revoke or cutoff).
      A strict handshake check (only `websocket`, `GET`/1.1, no body, duplicate
      headers refused, `Sec-WebSocket-Accept` verified), URL query values masked
      in the log with a keyed fingerprint, socket/rate/volume caps, and no
      proxy-injected secret on a handshake (a fetch grant instead). On by
      default; the switch is **Settings → Features**, with `SADBOX_WS_EGRESS=0/1`
      as a deployment veto/force. Frames are not inspected. Plan:
      [`WEBSOCKET-EGRESS-PLAN.md`](WEBSOCKET-EGRESS-PLAN.md).
- [x] **Vault KEK in Keychain** (macOS) and a compose secret on Linux. macOS
      keeps the master key in the login Keychain by default (importing and
      removing an existing keyfile); `SADBOX_KEYCHAIN=0` keeps the data-dir
      keyfile. `sadbox key status|migrate|export` inspects/moves it safely and
      `sadbox doctor` reports the source. Compose users can mount a secret with
      `docker-compose.master-key.yml`; existing `SADBOX_MASTER_KEY_FILE` and
      `SADBOX_MASTER_KEY` sources keep working.
- [x] **Live env-file / proxy-env rotation.** Env and proxy files are rewritten
      live; new shells and interactive shells at the next prompt pick them up,
      and proxy env changes are also refreshed on start/route changes. Processes
      already running keep their old environment until restarted.
- [x] **Workdir `.env` writer.** A marked managed block in `~/workdir/.env`
      carries only proxy placeholders; the rest of the file is untouched and the
      block is removed when no proxy items remain. Real fetch values stay only
      in `~/.sadbox/env`.
- [x] **DB backup.** A periodic `VACUUM INTO` copy (above); Litestream for
      continuous replication is still an option if a day of loss is too much.
- [ ] **Scale measurements.** RAM/balloon behavior with 10+ idle VMs; workdir
      copy-in throughput for 1–2 GB repos (open questions #4, #5).
- [ ] **L7: snapshots.** CH snapshot/restore for near-instant resume (Linux).
- [x] **Documented btrfs/xfs reflink storage.** `sadbox doctor` and `setup`
      probe the data dir with `cp --reflink=always` and report reflink vs
      full-copy mode; INSTALL explains putting `SADBOX_DATA` (or compose
      `/data`) on btrfs/xfs. CH snapshot/restore remains under L7 snapshots.
- [ ] **Non-root-less virtiofs detection.** Agent history is mounted only with
      virtiofsd 1.11+ (or a uid-1000 host); without it a new VM starts without
      its history mounted. Either bundle a mapping virtiofsd or copy history
      in/out through the agent on every lifecycle.
- [ ] **Windows one-click installer / distro image.** Today the beta needs
      `install.sh` run inside WSL by hand.

## Docs and housekeeping

- [x] **Readable release notes.** `feature-to-main.yml` titles a PR from the
      branch's first commit (with a commit list in the body), and the release
      workflow groups notes by `feat` / `fix` / `perf` / `docs` / maintenance
      instead of listing "Merge feature/… into main". A release published in
      the UI with GitHub's generated notes is rewritten from the commits after
      publish (the button itself only lists PR titles).
- [ ] Edit v0.4.4's release notes by hand, if wanted (generated before the
      commit-based notes).
- [ ] Releases v0.4.1–v0.4.3 have no binaries. Delete them, or note on each
      to use v0.4.4.
- [ ] Keep this file and `ROADMAP.md` current at each release: move shipped
      items out, do not leave "in progress on `feature/…`" text behind.
