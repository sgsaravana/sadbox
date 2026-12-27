import { join, resolve, dirname } from "path";
import { homedir } from "os";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { timingSafeEqual } from "crypto";
import { config, VERSION } from "../config";
import { renderMetrics } from "../metrics";
import { staticRoutes, aceFiles } from "../assets";
import { perfOn, perfSnapshot, perfTime, routeKey } from "../perf";
import { getDriver } from "../driver";
import type { TerminalHandle } from "../driver/types";
import { addBinding, applyItem, createItem, deleteBinding, deleteItem, getItem, injectVault, listItems, projectVaultView, revealItem, revokeFetchGrant, setItemProjects, setProjectItems, updateItem } from "../core/vault";
import { backupWorkdir, backupsFor, deleteCheckpoint, listBackups, listCheckpoints, restoreBackup, updateCheckpoint } from "../core/backups";
import { connectSyncFolder, initWorkdirRepo, listProjects, markProjectUsed, setGitRemote, createProject, destroyProject, getProject, projectDetails, projectEvents, projectResourceHistory, projectResources, refFor, projectsWithLiveState, rebuildProject, restartProject, setProjectApp, setProjectCpus, setProjectMemory, startProject, stopProject, updateProjectApp } from "../core/projects";
import { optionalAppCatalog } from "../core/apps";
import { syncStatus, syncProject } from "../core/sync";
import { pushProject } from "../core/push";
import { invalidateGuestProbe } from "../core/probecache";
import { terminalLinks } from "../core/links";
import { uploadToTerminal } from "../core/uploads";
import { getSettings, updateSettings } from "../core/settings";
import { notificationsConfig, projectNotificationsView, setProjectNotifications } from "../core/notifications";
import { flagsView, setFlag, wsEgressEnabled } from "../core/flags";
import { baseImageToolchain } from "../core/toolchain";
import { latestToolVersions, updateTool } from "../core/toolupdates";
import { buildBaseImage } from "../core/baseimage";
import { deleteHistory, listHistory, liveHistoryKeys } from "../core/history";
import { deleteAgentSession, listAgentSessions } from "../core/sessions";
import { openAgentSession } from "../core/sessionopen";
import { compactAgentContext, listAgentContext } from "../core/agentcontext";
import { noteConnectionFailure, noteConnectionOk } from "../core/connectivity";
import { applyToRunning, forgetLogin, listLogins } from "../core/logins";
import { applySettingsToRunning, forgetAgentSettings, listAgentSettings } from "../core/agentsettings";
import { claudeLogin, refreshClaude } from "../net/claudeoauth";
import { createRule, deleteRule, isVaultRule, listRules, moveRule, createHeaderRule, deleteHeaderRule, listHeaderRules } from "../net/rules";
import { isCutOff, setCutoff } from "../net/cutoff";
import { setWsGrant, wsGrantUntil } from "../net/wsgrant";
import { closeProjectSockets, socketsOf } from "../net/wsregistry";
import { redactUrl } from "../net/wsurl";
import { clearProjectApprovals, resolveApproval, listPending, pendingCounts, subscribeApprovals } from "../net/approvals";
import { hostSummary, recentRequests, requestsBefore, subscribe } from "../net/events";
import { liveSubscribers, publishLive, subscribeLive } from "../core/live";
import { caCertPem } from "../net/ca";
import { AUTH_PATH, createForward, deleteForward, getForward, listForwards, noteUiOrigin, setForwardAccess } from "../net/forwards";
import { createNamedRoute, deleteNamedRoute, getNamedRoute, listNamedRoutes, routeDomain, routeHost, setNamedRouteAccess } from "../net/routes";
import { createLink, deleteLink, listLinks } from "../net/links";
import { AuthError, authEnabled, clearCookie, crossOrigin, forwardTicket, login, logout, safeNext, sessionCookie, sessionValid, signedIn, subscribeSession, tokenFrom } from "../core/auth";
import { FileError, commitStaged, deletePath, discardPaths, listStashes, stash, fileIndex, gitStatus, headFile, lastCommit, listBranches, listDir, makeDir, pushBranch, readFile, renamePath, stageFile, stagePaths, switchBranch, writeFile } from "../core/files";
import { displayHostPath, isWindowsPath, normalizeHostPath, windowsPathToWsl, wslRoots } from "../core/wsl";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const err = (e: unknown, status = 400) => json({ error: String(e instanceof Error ? e.message : e) }, status);

/** Static files: a strong-ish ETag from size+mtime (so a new build busts it),
 *  gzip on text for clients that accept it, and a cache policy. Repeat loads
 *  are a 304; the first load is ~1/3 the size (Q-06). */
const gzipped = new Map<string, { key: string; body: Uint8Array }>();
function serveAsset(req: Request, file: string, type: string, maxAgeSec: number): Response {
  const st = statSync(file);
  const etag = `W/"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
  const headers: Record<string, string> = {
    "content-type": type,
    etag,
    "cache-control": maxAgeSec > 0 ? `public, max-age=${maxAgeSec}` : "no-cache",
  };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  const textual = /^(text\/|application\/(json|javascript))/.test(type) || type.includes("svg");
  const acceptsGzip = (req.headers.get("accept-encoding") ?? "").includes("gzip");
  if (textual && acceptsGzip && st.size > 1_024) {
    const key = `${st.size}:${st.mtimeMs}`;
    let hit = gzipped.get(file);
    if (!hit || hit.key !== key) {
      hit = { key, body: Bun.gzipSync(new Uint8Array(readFileSync(file))) };
      gzipped.set(file, hit);
    }
    headers["content-encoding"] = "gzip";
    headers["vary"] = "accept-encoding";
    return new Response(hit.body as unknown as BodyInit, { headers });
  }
  return new Response(Bun.file(file), { headers });
}

// An SSE client that stops reading must not grow the supervisor's memory: the
// stream queue is capped by bytes and closed when it fills. The same wrapper
// closes the stream when its browser session is signed out or expires.
const STREAM_QUEUE_BYTES = 512 * 1024;
const STREAM_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" };

function eventStream(token: string | null, start: (send: (obj: unknown) => void) => () => void): Response {
  const enc = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cleanup = () => {};
  let unwatch = () => {};
  let hb: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (hb) { clearInterval(hb); hb = null; }
    unwatch();
    cleanup();
    try { controller?.close(); } catch {}
  };
  const sendRaw = (text: string) => {
    if (closed || !controller) return;
    if (controller.desiredSize !== null && controller.desiredSize <= 0) { close(); return; }
    try { controller.enqueue(enc.encode(text)); } catch { close(); }
  };
  const send = (obj: unknown) => sendRaw(`data: ${JSON.stringify(obj)}\n\n`);
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      unwatch = subscribeSession(token, close);
      cleanup = start(send);
      if (authEnabled() && token && !sessionValid(token)) { close(); return; }
      hb = setInterval(() => {
        if (authEnabled() && token && !sessionValid(token)) { close(); return; }
        sendRaw(": ping\n\n");
      }, 25_000);
    },
    cancel() { close(); },
  }, { highWaterMark: STREAM_QUEUE_BYTES, size: (chunk) => chunk?.byteLength ?? 1 });
  return new Response(stream, { headers: STREAM_HEADERS });
}

/** Server-sent events feed for one project's live network activity. Pushes a
 *  snapshot on connect, then request/pending/resolved events as they happen. */
function netStream(projectId: string, token: string | null): Response {
  return eventStream(token, (send) => {
    send({
      type: "snapshot",
      requests: recentRequests(projectId),
      pending: listPending(projectId),
      rules: listRules(projectId),
      headerRules: listHeaderRules(projectId),
      cutoff: isCutOff(projectId),
      ws: { available: wsEgressEnabled(), until: wsGrantUntil(projectId) },
    });
    return subscribe(projectId, send);
  });
}

/** A-04: one sampler per project, shared by every open page (tabs), so three
 *  tabs cost one guest probe, not three. Started by the first subscriber and
 *  stopped by the last; state changes still go out the moment the core says so
 *  (publishState), not only on the next sample. */
type LiveSampler = { timer: ReturnType<typeof setTimeout> | null; busy: boolean; lastState: string | null };
const liveSamplers = new Map<string, LiveSampler>();

function sampleLive(projectId: string): void {
  const s = liveSamplers.get(projectId);
  if (!s) return;
  s.timer = null;
  if (s.busy) return;
  s.busy = true;
  void projectResources(projectId).then((r) => {
    publishLive(projectId, { type: "resources", ...r });
    // the first sample is not a change; a later one tells open pages to
    // re-fetch details (a VM that stopped outside this tab, say)
    if (s.lastState === null) s.lastState = r.state;
    else if (r.state !== s.lastState) {
      s.lastState = r.state;
      publishLive(projectId, { type: "state", state: r.state, error: null });
    }
  }).catch(() => {
    if (!getProject(projectId)) {
      publishLive(projectId, { type: "state", state: "destroyed", error: null });
      stopLiveSampler(projectId);
    }
  }).finally(() => {
    s.busy = false;
    if (liveSamplers.has(projectId) && !s.timer) {
      s.timer = setTimeout(() => sampleLive(projectId), Math.max(1_000, config.statsMinMs));
    }
  });
}

function startLiveSampler(projectId: string): void {
  if (liveSamplers.has(projectId)) return;
  liveSamplers.set(projectId, { timer: null, busy: false, lastState: null });
  sampleLive(projectId);
}

function stopLiveSampler(projectId: string): void {
  const s = liveSamplers.get(projectId);
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  liveSamplers.delete(projectId);
}

/** Server-sent events for one project's detail view (A-04): the resources
 *  sample and any state change as it happens, so the page makes no periodic
 *  requests of its own. A page that loses the stream falls back to a 30 s poll
 *  in web/app.js. */
function liveStream(projectId: string, token: string | null): Response {
  return eventStream(token, (send) => {
    const unsub = subscribeLive(projectId, send);
    startLiveSampler(projectId);
    return () => {
      unsub();
      if (liveSubscribers(projectId) === 0) stopLiveSampler(projectId);
    };
  });
}

/** App-wide approval stream for browser notifications: approvals from every
 *  project, so a page can notify the user even when no project page is open. */
function notificationsStream(token: string | null): Response {
  return eventStream(token, (send) => {
    const names = Object.fromEntries(listProjects().map((p) => [p.id, p.name]));
    send({
      type: "snapshot",
      pending: listPending().map((p) => ({ ...p, projectName: names[p.projectId] ?? p.projectId })),
      projects: names,
    });
    return subscribeApprovals((ev) => {
      if (ev.type === "pending") {
        send({ ...ev, projectName: getProject(ev.projectId)?.name ?? ev.projectId });
      } else {
        send(ev);
      }
    });
  });
}

type TermConn = { projectId: string; cols: number; rows: number; token: string | null; term?: TerminalHandle; stopAuth?: () => void; lastUsedMark?: number };

export function startServer() {
  const driver = getDriver();

  const server = Bun.serve<TermConn>({
    port: config.port,
    hostname: config.host,
    // Comfortably longer than a reverse proxy's upstream keep-alive, so Caddy
    // (or nginx) never reuses a connection this side has just dropped.
    idleTimeout: 255,
    async fetch(req, server) {
      const run = async () => {
      const url = new URL(req.url);
      const p = url.pathname;

      const termMatch = p.match(/^\/projects\/([\w-]+)\/term$/);

      // Another site's page must never drive this API or open a terminal, even
      // when sign-in is off: browsers attach an Origin to exactly these requests.
      if ((termMatch || !["GET", "HEAD", "OPTIONS"].includes(req.method)) && crossOrigin(req)) {
        return json({ error: "cross-origin request refused" }, 403);
      }

      // --- sign-in ---
      if (p === "/api/auth/login" && req.method === "POST") {
        try {
          const b = await req.json().catch(() => ({}));
          const token = await login(b.password);
          return new Response(JSON.stringify({ ok: true }), {
            headers: { "content-type": "application/json", "set-cookie": sessionCookie(req, token) },
          });
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : String(e) }, e instanceof AuthError ? e.status : 400);
        }
      }
      if (p === "/api/auth/logout" && req.method === "POST") {
        logout(tokenFrom(req));
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json", "set-cookie": clearCookie() },
        });
      }
      if (p === "/api/auth/status" && req.method === "GET") {
        return json({ enabled: authEnabled(), signedIn: signedIn(req) });
      }
      // liveness/readiness for a container or a pod: needs no session and
      // reports only that the supervisor is serving
      if (p === "/api/health" && req.method === "GET") {
        return json({ ok: true });
      }
      // Prometheus scrape endpoint: bearer-token protected and off unless a
      // token is configured, so a deployment cannot accidentally expose names.
      if (p === "/metrics" && req.method === "GET") {
        const token = config.metricsToken;
        if (!token) return json({ error: "metrics are disabled; set SADBOX_METRICS_TOKEN" }, 404);
        const auth = req.headers.get("authorization") ?? "";
        const expected = `Bearer ${token}`;
        const ok = auth.length === expected.length && timingSafeEqual(Buffer.from(auth), Buffer.from(expected));
        if (!ok) {
          return new Response("unauthorized\n", {
            status: 401,
            headers: { "content-type": "text/plain; charset=utf-8", "www-authenticate": 'Bearer realm="sadbox"' },
          });
        }
        return new Response(renderMetrics(), {
          headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" },
        });
      }
      // Everything else needs a session, except the login page and the static
      // script/style/vendor files (which are just this public repo's assets).
      const forwardOpen = p.match(/^\/forwards\/([\w-]+)\/open$/);
      const routeOpen = p.match(/^\/routes\/([\w-]+)\/open$/);
      const page = p === "/" || p === "/terminal" || p === "/editor" || forwardOpen != null || routeOpen != null;
      const needsSession = page || termMatch != null || p.startsWith("/api/");
      if (needsSession && !signedIn(req)) {
        if (page) {
          return new Response(null, { status: 302, headers: { location: `/login?next=${encodeURIComponent(p + url.search)}` } });
        }
        return json({ error: "not signed in" }, 401);
      }
      // the address the UI is opened at: where a forward sends a browser to sign in
      const uiHost = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
      if (page && uiHost) noteUiOrigin(`${req.headers.get("x-forwarded-proto") === "https" ? "https" : url.protocol.slice(0, -1)}://${uiHost}`);

      // open a port forward: a sign-in forward gets a one-time ticket, traded at
      // the forward's own address for its cookie (core/auth.ts, net/forwards.ts)
      if (forwardOpen) {
        const f = getForward(forwardOpen[1]);
        if (!f) return new Response("no such port forward", { status: 404 });
        let hostname = "localhost";
        try { hostname = new URL(`http://${uiHost}`).hostname; } catch {}
        // The forward's own listener is plain HTTP, so the link is http unless
        // the operator terminates TLS in front of the forward ports
        // (SADBOX_FORWARD_SCHEME=auto|https); see net/forwards.ts.
        const scheme = config.forwardScheme === "auto"
          ? (req.headers.get("x-forwarded-proto") === "https" ? "https" : url.protocol.slice(0, -1))
          : config.forwardScheme;
        const base = `${scheme}://${hostname}:${f.host_port}`;
        const next = safeNext(url.searchParams.get("next"));
        const location = f.access === "open" ? base + next
          : `${base}${AUTH_PATH}?t=${forwardTicket(req, f.id)}&next=${encodeURIComponent(next)}`;
        return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
      }

      // open a named route: its own host, through the same ticket/pass trade
      if (routeOpen) {
        const r = getNamedRoute(routeOpen[1]);
        if (!r) return new Response("no such named route", { status: 404 });
        if (!routeDomain()) return new Response("named routes need SADBOX_ROUTE_DOMAIN", { status: 400 });
        const scheme = req.headers.get("x-forwarded-proto") === "https" ? "https" : url.protocol.slice(0, -1);
        const base = `${scheme}://${routeHost(r.name)}`;
        const next = safeNext(url.searchParams.get("next"));
        const location = r.access === "open" ? base + next
          : `${base}${AUTH_PATH}?t=${forwardTicket(req, r.id)}&next=${encodeURIComponent(next)}`;
        return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
      }
      if (p === "/login" && signedIn(req)) {
        return new Response(null, { status: 302, headers: { location: safeNext(url.searchParams.get("next")) } });
      }

      // terminal websocket: /projects/:id/term?cols=N&rows=N
      if (termMatch) {
        const cols = Math.max(2, Number(url.searchParams.get("cols")) || 80);
        const rows = Math.max(2, Number(url.searchParams.get("rows")) || 24);
        if (server.upgrade(req, { data: { projectId: termMatch[1], cols, rows, token: tokenFrom(req) } })) return;
        return new Response("upgrade failed", { status: 400 });
      }

      try {
        if (p === "/api/projects" && req.method === "GET") {
          return json(await projectsWithLiveState());
        }
        if (p === "/api/projects" && req.method === "POST") {
          const b = await req.json();
          const git = b.git?.remote
            ? { remote: String(b.git.remote).trim(), token: b.git.token ? String(b.git.token) : undefined }
            : undefined;
          return json(await createProject({
            name: b.name,
            // a Windows path pasted on WSL becomes its /mnt/<drive> form
            sourcePath: (b.sourcePath && normalizeHostPath(String(b.sourcePath))) || undefined, // none ⇒ clone mode (or empty)
            empty: b.empty === true,
            apps: b.apps, optionalApps: b.optionalApps, secretIds: b.secretIds, git,
          }), 201);
        }
        // the optional apps a VM may be given (Blender, …), from the catalog
        if (p === "/api/apps" && req.method === "GET") {
          return json({ apps: optionalAppCatalog() });
        }
        let m = p.match(/^\/api\/projects\/([\w-]+)$/);
        if (m && req.method === "DELETE") {
          // force=1 destroys without first copying the workdir out (the UI asks
          // a second time when that copy failed)
          await destroyProject(m[1], { force: url.searchParams.get("force") === "1" });
          return json({ ok: true });
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/details$/);
        if (m && req.method === "GET") {
          return json(await projectDetails(m[1], { refresh: url.searchParams.get("refresh") === "1" }));
        }
        // the conversations in this project's history store (read-only), and
        // opening one in the VM (start it if stopped, resume in a tmux window)
        m = p.match(/^\/api\/projects\/([\w-]+)\/sessions$/);
        if (m && req.method === "GET") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          return json(listAgentSessions(pj));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/sessions\/open$/);
        if (m && req.method === "POST") {
          const b = await req.json().catch(() => ({}));
          try {
            return json(await openAgentSession(m[1], (b as { tool?: unknown }).tool, (b as { sessionId?: unknown }).sessionId));
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return json({ error: msg }, /not found in this project/.test(msg) ? 404 : 400);
          }
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/sessions\/([a-z]+)\/([^/]+)$/);
        if (m && req.method === "DELETE") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          try {
            return json(deleteAgentSession(pj, m[2], decodeURIComponent(m[3])));
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return json({ error: msg }, /not found in this project/.test(msg) ? 404 : 400);
          }
        }
        // how full the live agents' context windows are, and asking one to
        // compact its conversation (threshold comes from the supervisor)
        m = p.match(/^\/api\/projects\/([\w-]+)\/agent-context$/);
        if (m && req.method === "GET") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          const threshold = getSettings().contextCompactPercent;
          if (pj.state !== "running") return json({ running: false, threshold, sessions: [] });
          return json({ running: true, threshold, sessions: listAgentContext(pj) });
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/agent-context\/compact$/);
        if (m && req.method === "POST") {
          const b: unknown = await req.json().catch(() => ({}));
          const body = b && typeof b === "object" ? b as Record<string, unknown> : {};
          try {
            return json(await compactAgentContext(m[1], body.tool, body.sessionId));
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return json({ error: msg }, /not found in this project/.test(msg) ? 404 : 400);
          }
        }
        // workdir checkpoints: a visible timeline over the same archives the
        // rebuild/destroy/stop/timer copies make, with labels and pinning.
        m = p.match(/^\/api\/projects\/([\w-]+)\/checkpoints$/);
        if (m && req.method === "GET") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          return json({ dir: backupsFor(pj.id), checkpoints: listCheckpoints(pj.id) });
        }
        if (m && req.method === "POST") {
          const pj = getProject(m[1]);
          if (!pj || pj.state === "destroyed") return json({ error: "project not found" }, 404);
          const b = await req.json().catch(() => ({} as { label?: unknown }));
          const checkpoint = await backupWorkdir({
            projectId: pj.id, ref: refFor(pj.name), trigger: "manual",
            label: typeof b?.label === "string" ? b.label : undefined,
          });
          if (checkpoint === undefined) {
            return json({ error: "no VM to checkpoint (the project has no VM, or backups are disabled)" }, 409);
          }
          invalidateGuestProbe(refFor(pj.name));
          if (checkpoint === null) {
            return json({ ok: true, checkpoint: null, message: "the workdir is empty — nothing to keep" });
          }
          return json({ ok: true, checkpoint }, 201);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/checkpoints\/([^/]+)$/);
        if (m && req.method === "PATCH") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          const b = await req.json().catch(() => ({} as { label?: unknown; pinned?: unknown }));
          try {
            return json({ ok: true, checkpoint: updateCheckpoint(pj.id, decodeURIComponent(m[2]), {
              ...(typeof b?.label === "string" || b?.label === null ? { label: b.label } : {}),
              ...(typeof b?.pinned === "boolean" ? { pinned: b.pinned } : {}),
            }) });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return json({ error: msg }, /no such checkpoint/.test(msg) ? 404 : 400);
          }
        }
        if (m && req.method === "DELETE") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          try {
            deleteCheckpoint(pj.id, decodeURIComponent(m[2]));
            return json({ ok: true });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return json({ error: msg }, /no such checkpoint/.test(msg) ? 404 : 400);
          }
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/checkpoints\/([^/]+)\/restore$/);
        if (m && req.method === "POST") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          const out = await restoreBackup({
            projectId: pj.id, ref: refFor(pj.name), file: decodeURIComponent(m[2]),
          });
          invalidateGuestProbe(refFor(pj.name));
          return json({ ok: true, ...out });
        }
        // legacy backups endpoints remain for clients that still use them
        m = p.match(/^\/api\/projects\/([\w-]+)\/backups$/);
        if (m && req.method === "GET") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          return json({ dir: backupsFor(pj.id), backups: listBackups(pj.id) });
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/backups\/([^/]+)\/restore$/);
        if (m && req.method === "POST") {
          const pj = getProject(m[1]);
          if (!pj) return json({ error: "project not found" }, 404);
          const out = await restoreBackup({
            projectId: pj.id, ref: refFor(pj.name), file: decodeURIComponent(m[2]),
          });
          invalidateGuestProbe(refFor(pj.name));
          return json({ ok: true, ...out });
        }
        // the detail view's live usage graph: CPU, memory and disk only
        m = p.match(/^\/api\/projects\/([\w-]+)\/resources$/);
        if (m && req.method === "GET") return json(await projectResources(m[1]));
        // A-04: one live stream for the detail view (state + resources)
        m = p.match(/^\/api\/projects\/([\w-]+)\/live$/);
        if (m && req.method === "GET") {
          if (!getProject(m[1])) return json({ error: "project not found" }, 404);
          return liveStream(m[1], tokenFrom(req));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/resources\/history$/);
        if (m && req.method === "GET") {
          return json(projectResourceHistory(m[1], String(url.searchParams.get("range") || "3m")));
        }
        // the project's event log — the create form shows real progress from it
        m = p.match(/^\/api\/projects\/([\w-]+)\/events$/);
        if (m && req.method === "GET") {
          if (!getProject(m[1])) return json({ error: "project not found" }, 404);
          const after = Number(url.searchParams.get("after")) || 0;
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 100));
          const tail = url.searchParams.get("tail") === "1";
          return json(projectEvents(m[1], after, limit, tail));
        }
        // optional apps: install one into this VM now / remove it again
        m = p.match(/^\/api\/projects\/([\w-]+)\/apps$/);
        if (m && req.method === "POST") {
          const b = await req.json();
          return json(await setProjectApp(m[1], b.id, true));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/apps\/([\w-]+)$/);
        if (m && req.method === "DELETE") return json(await setProjectApp(m[1], m[2], false));
        // upgrade an installed app to the newest package in the VM's release
        m = p.match(/^\/api\/projects\/([\w-]+)\/apps\/([\w-]+)\/update$/);
        if (m && req.method === "POST") return json(await updateProjectApp(m[1], m[2]));
        // update an agent tool in this VM (Claude Code, omp, opencode, Bun);
        // an optional {version} installs a pinned release instead of latest
        m = p.match(/^\/api\/projects\/([\w-]+)\/tools\/([a-z0-9-]+)\/update$/);
        if (m && req.method === "POST") {
          const b = await req.json().catch(() => ({}));
          return json(await updateTool(m[1], m[2], (b as { version?: unknown })?.version));
        }
        // the vault items a project may use (and what its VM holds for each)
        m = p.match(/^\/api\/projects\/([\w-]+)\/vault$/);
        if (m && req.method === "GET") return json(projectVaultView(m[1]));
        if (m && req.method === "PUT") {
          const b = await req.json();
          setProjectItems(m[1], b.itemIds ?? []);
          if (getProject(m[1])?.state === "running") await injectVault(m[1]);
          return json(projectVaultView(m[1]));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/sync$/);
        if (m && req.method === "POST") {
          const b = await req.json().catch(() => ({}));
          return json(await syncProject(m[1], { force: b.force === true }));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/push$/);
        if (m && req.method === "POST") {           // copy the local folder into the VM
          const b = await req.json().catch(() => ({}));
          return json(await pushProject(m[1], { force: b.force === true }));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/term\/links$/);
        if (m && req.method === "GET") return json(await terminalLinks(m[1]));
        m = p.match(/^\/api\/projects\/([\w-]+)\/term\/upload$/);
        if (m && req.method === "POST") {            // one file's bytes as the request body
          const rawLen = req.headers.get("content-length");
          const len = rawLen == null ? NaN : Number(rawLen);
          return json(await uploadToTerminal(m[1], url.searchParams.get("name"), req.body, {
            contentLength: Number.isFinite(len) && len >= 0 ? len : undefined,
          }));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/rebuild$/);
        if (m && req.method === "POST") {
          // the workdir is copied to this machine first; force skips that when it fails
          const b = await req.json().catch(() => ({} as { force?: boolean }));
          return json(await rebuildProject(m[1], { force: Boolean(b?.force) }));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/(start|stop|restart)$/);
        if (m && req.method === "POST") {
          return json(await (m[2] === "start" ? startProject : m[2] === "stop" ? stopProject : restartProject)(m[1]));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/memory$/);
        if (m && req.method === "PUT") {            // restarts the VM if it is running
          const b = await req.json();
          return json(await setProjectMemory(m[1], b.memoryMB));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/cpus$/);
        if (m && req.method === "PUT") {            // restarts the VM if it is running
          const b = await req.json();
          return json(await setProjectCpus(m[1], b.cpus));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/sync-folder$/);
        if (m && req.method === "PUT") {            // connect a local folder to a cloned project
          const b = await req.json();
          return json(await connectSyncFolder(m[1], b.path ? normalizeHostPath(String(b.path)) : null));
        }
        if (m && req.method === "DELETE") return json(await connectSyncFolder(m[1], null));
        m = p.match(/^\/api\/projects\/([\w-]+)\/git-remote$/);
        if (m && req.method === "PUT") {            // add or change origin on an existing VM
          const b = await req.json();
          return json(await setGitRemote(m[1], { remote: b.remote, token: b.token ? String(b.token) : undefined }));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/git-init$/);
        if (m && req.method === "POST") {           // an empty project's workdir as a repository
          return json(await initWorkdirRepo(m[1]));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/sync\/status$/);
        if (m && req.method === "GET") return json(await syncStatus(m[1]));

        // --- per-project network proxy: live feed, approvals, rules, headers ---
        m = p.match(/^\/api\/projects\/([\w-]+)\/net\/stream$/);
        if (m && req.method === "GET") return netStream(m[1], tokenFrom(req));
        m = p.match(/^\/api\/projects\/([\w-]+)\/net\/requests$/);
        if (m && req.method === "GET") {
          // ?before=<ms>&limit=N pages back through the stored log; without it: the live view's recent requests
          const before = Number(url.searchParams.get("before"));
          if (before) return json({ requests: requestsBefore(m[1], before, Number(url.searchParams.get("limit")) || 200) });
          return json({ requests: recentRequests(m[1]), pending: listPending(m[1]) });
        }
        // requests per host since ?since=<ms> (default: the last 24 hours)
        m = p.match(/^\/api\/projects\/([\w-]+)\/net\/hosts$/);
        if (m && req.method === "GET") {
          return json(hostSummary(m[1], Number(url.searchParams.get("since")) || Date.now() - 86_400_000));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/net\/approvals\/([\w-]+)$/);
        if (m && req.method === "POST") {
          const b = await req.json();
          return json({ ok: resolveApproval(m[2], b.action === "block" ? "block" : "allow", b.duration) });
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/net\/rules$/);
        if (m && req.method === "GET") return json(listRules(m[1]));
        if (m && req.method === "POST") {
          const b = await req.json();
          return json(createRule({ scope: "project", projectId: m[1], action: b.action, host: b.host, path: b.path, method: b.method, protocol: b.protocol, expiresAt: b.expiresAt, note: b.note }), 201);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/net\/rules\/([\w-]+)$/);
        // an allow that comes from a vault item goes with the item's binding or the project's access
        if (m && (req.method === "DELETE" || req.method === "PATCH") && isVaultRule(m[2])) {
          const r = listRules(m[1]).find((x) => x.id === m![2]);
          return err(r ? `allowed by vault item ${r.secret_name}: remove its binding for ${r.host}, or this project's access to it` : "rule not found", r ? 409 : 404);
        }
        if (m && req.method === "DELETE") { deleteRule(m[2]); return json({ ok: true }); }
        // move a rule between this project and all projects: {scope: "global" | "project"}
        if (m && req.method === "PATCH") {
          const b = await req.json();
          // only this project's own rules or global ones can be moved from here
          if (!listRules(m[1]).some((r) => r.id === m![2])) return err("rule not found", 404);
          return json(moveRule(m[2], b.scope, m[1]));
        }
        // one-click internet cutoff ({cutoff}) and the outbound-WebSocket grant
        // ({wsMinutes}; 0 revokes)
        m = p.match(/^\/api\/projects\/([\w-]+)\/network$/);
        if (m && req.method === "PUT") {
          const b = await req.json();
          const out: Record<string, unknown> = {};
          if (typeof b.cutoff === "boolean") out.cutoff = setCutoff(m[1], b.cutoff);
          if (typeof b.wsMinutes === "number") {
            out.wsUntil = setWsGrant(m[1], b.wsMinutes);
            if (!out.wsUntil) {
              closeProjectSockets(m[1], "grant-revoked");
              clearProjectApprovals(m[1], "WebSockets turned off", "ws");
            }
          }
          return json(out);
        }
        // open outbound WebSocket sockets, and a way to close one (all of them)
        m = p.match(/^\/api\/projects\/([\w-]+)\/ws$/);
        if (m && req.method === "GET") {
          return json({
            available: wsEgressEnabled(),
            until: wsGrantUntil(m[1]),
            sockets: socketsOf(m[1]).map((h) => ({
              id: h.id, host: h.host, path: redactUrl(h.path).path, ruleId: h.ruleId, openedAt: h.openedAt,
              bytesIn: h.bytesIn, bytesOut: h.bytesOut,
            })),
          });
        }
        if (m && req.method === "DELETE") {
          closeProjectSockets(m[1], "revoked");
          return json({ ok: true });
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/ws\/([\w-]+)$/);
        if (m && req.method === "DELETE") {
          const h = socketsOf(m[1]).find((x) => x.id === m![2]);
          if (!h) return err("socket not found", 404);
          h.close("revoked");
          return json({ ok: true });
        }
        // per-project browser notification overrides (null = inherit app-wide)
        m = p.match(/^\/api\/projects\/([\w-]+)\/notifications$/);
        if (m && req.method === "GET") {
          const view = projectNotificationsView(m[1]);
          return view ? json(view) : json({ error: "project not found" }, 404);
        }
        if (m && (req.method === "PUT" || req.method === "PATCH")) {
          const b = await req.json().catch(() => ({}));
          try {
            setProjectNotifications(m[1], { enabled: b.enabled, sound: b.sound });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return json({ error: msg }, /project not found/.test(msg) ? 404 : 400);
          }
          return json(projectNotificationsView(m[1]));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/net\/headers$/);
        if (m && req.method === "GET") return json(listHeaderRules(m[1]));
        if (m && req.method === "POST") {
          const b = await req.json();
          return json(createHeaderRule({ scope: "project", projectId: m[1], host: b.host, direction: b.direction, op: b.op, header: b.header, value: b.value, valueSecretId: b.valueSecretId }), 201);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/net\/headers\/([\w-]+)$/);
        if (m && req.method === "DELETE") { deleteHeaderRule(m[2]); return json({ ok: true }); }

        // --- workdir files, for the browser editor (paths relative to the workdir) ---
        m = p.match(/^\/api\/projects\/([\w-]+)\/files$/);
        if (m && req.method === "GET") return json(await listDir(m[1], url.searchParams.get("path") ?? ""));
        if (m && req.method === "POST") {           // new folder
          const b = await req.json();
          const out = await makeDir(m[1], b.path);
          markProjectUsed(m[1]);
          return json(out, 201);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/index$/);
        if (m && req.method === "GET") return json(await fileIndex(m[1]));
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/status$/);
        if (m && req.method === "GET") {
          // git state per path, for the tree's colours; ?ignored=1 asks for
          // ignored files too (the editor's explicit toggle — they are not
          // scanned on every poll)
          return json(await gitStatus(m[1], { ignored: url.searchParams.get("ignored") === "1" }));
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/stage$/);
        if (m && req.method === "POST") {           // stage / unstage whole files
          const b = await req.json();
          const out = await stagePaths(m[1], b.paths, b.on);
          markProjectUsed(m[1]);
          return json(out);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/commit$/);
        if (m && req.method === "POST") {           // commit what is staged
          const b = await req.json();
          const out = await commitStaged(m[1], b.message, { amend: b.amend === true });
          markProjectUsed(m[1]);
          return json(out);
        }
        if (m && req.method === "GET") return json(await lastCommit(m[1])); // what "amend" would rewrite
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/push$/);
        if (m && req.method === "POST") {           // push the VM's branch to its origin
          const b = await req.json().catch(() => ({}));
          const out = await pushBranch(m[1], { force: b.force === true });
          markProjectUsed(m[1]);
          return json(out);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/discard$/);
        if (m && req.method === "POST") {           // throw away uncommitted changes
          const b = await req.json();
          const out = await discardPaths(m[1], b.paths);
          markProjectUsed(m[1]);
          return json(out);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/stash$/);
        if (m && req.method === "GET") return json(await listStashes(m[1]));
        if (m && req.method === "POST") {           // push / pop / drop
          const b = await req.json();
          const out = await stash(m[1], b.action, { index: b.index, message: b.message });
          markProjectUsed(m[1]);
          return json(out);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/branch$/);
        if (m && req.method === "GET") return json(await listBranches(m[1]));
        if (m && req.method === "POST") {           // switch branch in the VM (or create one)
          const b = await req.json();
          const out = await switchBranch(m[1], b.name, { create: b.create === true });
          markProjectUsed(m[1]);
          return json(out);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/files\/rename$/);
        if (m && req.method === "POST") {
          const b = await req.json();
          const out = await renamePath(m[1], b.from, b.to);
          markProjectUsed(m[1]);
          return json(out);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/file\/head$/);
        if (m && req.method === "GET") return json(await headFile(m[1], url.searchParams.get("path"))); // as last committed
        m = p.match(/^\/api\/projects\/([\w-]+)\/file\/index$/);
        if (m && req.method === "PUT") {            // stage: set what the index holds for this file
          const b = await req.json();
          const out = await stageFile(m[1], b.path, b.content, b.expect);
          markProjectUsed(m[1]);
          return json(out);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/file$/);
        if (m && req.method === "GET") return json(await readFile(m[1], url.searchParams.get("path")));
        if (m && req.method === "PUT") {            // save (baseHash guards against clobbering the agent's edits)
          const b = await req.json();
          const out = await writeFile(m[1], b.path, b.content, { baseHash: b.baseHash, force: b.force === true });
          markProjectUsed(m[1]);
          return json(out);
        }
        if (m && req.method === "DELETE") {
          const out = await deletePath(m[1], url.searchParams.get("path"));
          markProjectUsed(m[1]);
          return json(out);
        }

        // --- project links (this VM may reach one port of another) ---
        m = p.match(/^\/api\/projects\/([\w-]+)\/links$/);
        if (m && req.method === "GET") return json(listLinks(m[1]));
        if (m && req.method === "POST") {
          const b = await req.json();
          try { return json(createLink(m[1], { to: b.to, port: b.port }), 201); }
          catch (e) { return json({ error: (e as Error).message }, 400); }
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/links\/([\w-]+)$/);
        if (m && req.method === "DELETE") { deleteLink(m[1], m[2]); return json({ ok: true }); }

        // --- per-project port forwards (host port → VM port) ---
        m = p.match(/^\/api\/projects\/([\w-]+)\/forwards$/);
        if (m && req.method === "GET") return json({ host: config.forwardHost, forwards: listForwards(m[1]) });
        if (m && req.method === "POST") {
          const b = await req.json();
          return json(await createForward(m[1], { hostPort: b.hostPort, guestPort: b.guestPort, access: b.access }), 201);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/forwards\/([\w-]+)$/);
        if (m && req.method === "DELETE") { deleteForward(m[1], m[2]); return json({ ok: true }); }
        if (m && req.method === "PATCH") return json(await setForwardAccess(m[1], m[2], (await req.json()).access));

        // --- per-project named routes (name.domain → VM port, via Caddy) ---
        m = p.match(/^\/api\/projects\/([\w-]+)\/routes$/);
        if (m && req.method === "GET") return json({ domain: routeDomain() || null, routes: listNamedRoutes(m[1]) });
        if (m && req.method === "POST") {
          const b = await req.json();
          return json(await createNamedRoute(m[1], { name: b.name, guestPort: b.guestPort, access: b.access }), 201);
        }
        m = p.match(/^\/api\/projects\/([\w-]+)\/routes\/([\w-]+)$/);
        if (m && req.method === "DELETE") { deleteNamedRoute(m[1], m[2]); return json({ ok: true }); }
        if (m && req.method === "PATCH") return json(setNamedRouteAccess(m[1], m[2], (await req.json()).access));

        // --- global network rules + shared proxy endpoints ---
        if (p === "/api/net/rules" && req.method === "GET") return json(listRules());
        if (p === "/api/net/rules" && req.method === "POST") {
          const b = await req.json();
          return json(createRule({ scope: "global", action: b.action, host: b.host, path: b.path, method: b.method, protocol: b.protocol, expiresAt: b.expiresAt, note: b.note }), 201);
        }
        m = p.match(/^\/api\/net\/rules\/([\w-]+)$/);
        if (m && req.method === "DELETE") { deleteRule(m[1]); return json({ ok: true }); }
        if (p === "/api/net/headers" && req.method === "GET") return json(listHeaderRules());
        if (p === "/api/net/headers" && req.method === "POST") {
          const b = await req.json();
          return json(createHeaderRule({ scope: "global", host: b.host, direction: b.direction, op: b.op, header: b.header, value: b.value, valueSecretId: b.valueSecretId }), 201);
        }
        m = p.match(/^\/api\/net\/headers\/([\w-]+)$/);
        if (m && req.method === "DELETE") { deleteHeaderRule(m[1]); return json({ ok: true }); }
        if (p === "/api/net/pending" && req.method === "GET") return json(pendingCounts());
        if (p === "/api/net/ca" && req.method === "GET") {
          return new Response(caCertPem() || "", {
            headers: { "content-type": "application/x-pem-file", "content-disposition": "attachment; filename=sadbox-proxy-ca.crt" },
          });
        }

        // folder picker: list subdirectories of a host path. On WSL a Windows
        // path (C:\Users\me) is accepted and answered in its /mnt/c form, with
        // a displayPath for the UI.
        if (p === "/api/fs/dirs" && req.method === "GET") {
          const raw = url.searchParams.get("path") || homedir();
          if (isWindowsPath(raw) && !windowsPathToWsl(raw)) {
            return err("UNC paths are not mounted inside WSL — move the folder to a drive, or clone it from a git remote", 400);
          }
          const path = resolve(normalizeHostPath(raw));
          if (!existsSync(path) || !statSync(path).isDirectory()) {
            return err(`not a directory: ${path}`, 400);
          }
          const dirs = readdirSync(path, { withFileTypes: true })
            .filter((e) => e.isDirectory() && !e.name.startsWith("."))
            .map((e) => ({
              name: e.name,
              isGitRepo: existsSync(join(path, e.name, ".git")),
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
          const parent = dirname(path) !== path ? dirname(path) : null;
          return json({
            path,
            displayPath: displayHostPath(path),
            parent,
            parentDisplayPath: parent ? displayHostPath(parent) : null,
            isGitRepo: existsSync(join(path, ".git")),
            home: homedir(),
            roots: wslRoots(),
            dirs,
          });
        }

        // the VM backend's own service (Apple's container-apiserver): up or not, and why
        if (p === "/api/system/status" && req.method === "GET") {
          // the dashboard shows both versions: sadbox's own (this build) and
          // the VM backend's
          return json({ ...(await getDriver().serviceStatus()), sadboxVersion: VERSION });
        }

        // dev-only counters (SADBOX_PERF=1): per endpoint and driver op timings,
        // proxy cache hits/misses. Disabled counters report enabled: false.
        if (p === "/api/perf" && req.method === "GET") return json(perfSnapshot());

        // agent history kept per project id (core/history.ts)
        if (p === "/api/history" && req.method === "GET") return json(listHistory());

        // ---- agents: logins, shared settings and history (Agents page)
        if (p === "/api/agents" && req.method === "GET") {
          return json({ logins: listLogins(), settings: listAgentSettings(), history: listHistory(), liveKeys: liveHistoryKeys() });
        }
        if (p === "/api/agents/apply" && req.method === "POST") return json(await applyToRunning());
        if (p === "/api/agents/settings/apply" && req.method === "POST") return json(await applySettingsToRunning());
        const sm = p.match(/^\/api\/agents\/settings\/([^/]+)$/);
        if (sm && req.method === "DELETE") {
          if (!forgetAgentSettings(decodeURIComponent(sm[1]))) return json({ error: "no settings for that agent" }, 404);
          return json({ ok: true });
        }
        if (p === "/api/agents/claude/refresh" && req.method === "POST") {
          if (!claudeLogin()) return json({ error: "sadbox holds no Claude login" }, 404);
          return json({ ok: await refreshClaude("asked from the Agents page"), logins: listLogins() });
        }
        const lm = p.match(/^\/api\/agents\/logins\/([^/]+)\/([^/]+)$/);
        if (lm && req.method === "DELETE") {
          if (!forgetLogin(decodeURIComponent(lm[1]), decodeURIComponent(lm[2]))) return json({ error: "no such login" }, 404);
          return json({ ok: true });
        }
        const hm = p.match(/^\/api\/agents\/history\/([^/]+)$/);
        if (hm && req.method === "DELETE") {
          try { deleteHistory(decodeURIComponent(hm[1]), liveHistoryKeys()); } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400); }
          return json({ ok: true });
        }

        // toolchain baked into the image new projects boot from (name + version)
        if (p === "/api/toolchain" && req.method === "GET") {
          return json(await baseImageToolchain(url.searchParams.get("refresh") === "1"));
        }
        // latest releases of the agent tools that can be updated in place
        if (p === "/api/tools/latest" && req.method === "GET") {
          return json(await latestToolVersions(url.searchParams.get("refresh") === "1"));
        }
        // build the base image now (Settings → Base image), after a version pin
        // changed; new VMs pick it up, existing ones on their next Rebuild
        if (p === "/api/base-image/build" && req.method === "POST") {
          if (process.env.SADBOX_BASE_IMAGE) {
            return json({ error: "SADBOX_BASE_IMAGE names this image, so sadbox does not build it" }, 400);
          }
          await buildBaseImage();
          return json({ ok: true });
        }

        if (p === "/api/settings" && req.method === "GET") {
          return json({ ...getSettings(), flags: flagsView() });
        }
        if (p === "/api/settings" && req.method === "PUT") {
          const b = await req.json();
          // flags first: a refusal (environment-managed or unknown) must not
          // leave half of the form saved
          if (b.flags && typeof b.flags === "object") {
            for (const [key, value] of Object.entries(b.flags)) {
              if (typeof value === "boolean") setFlag(key, value);
            }
          }
          const next = updateSettings({
            defaultCpus: b.defaultCpus, defaultMemoryMB: b.defaultMemoryMB, defaultDiskGB: b.defaultDiskGB,
            projectSort: b.projectSort,
            baseTools: b.baseTools, restoreWorkspace: b.restoreWorkspace, resumeAgents: b.resumeAgents,
            contextCompactPercent: b.contextCompactPercent,
            notificationsEnabled: b.notificationsEnabled, notificationSound: b.notificationSound,
          });
          return json({ ...next, flags: flagsView() });
        }
        if (p === "/api/notifications" && req.method === "GET") {
          return json(notificationsConfig());
        }
        if (p === "/api/notifications/stream" && req.method === "GET") {
          return notificationsStream(tokenFrom(req));
        }

        // ---- vault ----
        if (p === "/api/vault" && req.method === "GET") return json(listItems());
        if (p === "/api/vault" && req.method === "POST") {
          const b = await req.json();
          const made = createItem({
            name: b.name, note: b.note, value: b.value, kind: b.kind, type: b.type, mode: b.mode, inEnv: b.inEnv,
            askOnFetch: b.askOnFetch, swapUrl: b.swapUrl, swapBody: b.swapBody, bindings: b.bindings, projectIds: b.projectIds,
          });
          return json(await applyItem(made.id), 201); // into the running VMs it was given to
        }
        m = p.match(/^\/api\/vault\/([\w-]+)$/);
        if (m && req.method === "GET") return json(getItem(m[1]));
        if (m && req.method === "PATCH") {
          const b = await req.json();
          return json(await updateItem(m[1], {
            name: b.name, note: b.note, value: b.value, kind: b.kind, type: b.type, mode: b.mode, inEnv: b.inEnv, askOnFetch: b.askOnFetch,
            swapUrl: b.swapUrl, swapBody: b.swapBody,
          }));
        }
        if (m && req.method === "DELETE") {
          await deleteItem(m[1]);
          return json({ ok: true });
        }
        // the eye icon: a secret's value (logged)
        m = p.match(/^\/api\/vault\/([\w-]+)\/value$/);
        if (m && req.method === "GET") return json(revealItem(m[1]));
        m = p.match(/^\/api\/vault\/([\w-]+)\/projects$/);
        if (m && req.method === "PUT") {
          const b = await req.json();
          return json(await setItemProjects(m[1], b.projectIds ?? []));
        }
        // take back "fetch without asking" from a project
        m = p.match(/^\/api\/vault\/([\w-]+)\/grants\/([\w-]+)$/);
        if (m && req.method === "DELETE") return json(revokeFetchGrant(m[1], m[2]));
        // where a proxy item's real value may go
        m = p.match(/^\/api\/vault\/([\w-]+)\/bindings$/);
        if (m && req.method === "POST") {
          const b = await req.json();
          return json(addBinding(m[1], { host: b.host, path: b.path, method: b.method, header: b.header, expiresAt: b.expiresAt }), 201);
        }
        m = p.match(/^\/api\/vault\/([\w-]+)\/bindings\/([\w-]+)$/);
        if (m && req.method === "DELETE") {
          deleteBinding(m[1], m[2]);
          return json({ ok: true });
        }
      } catch (e) {
        if (e instanceof FileError) return json({ error: e.message, ...e.extra }, e.status);
        return err(e);
      }

      if (p.startsWith("/vendor/ace/")) {
        const f = aceFiles[p.slice("/vendor/ace/".length)];
        if (f) return serveAsset(req, f, "text/javascript", 3600);
      }
      if (p === "/api/editor/modes") {
        return json(Object.keys(aceFiles).filter((f) => f.startsWith("mode-")).map((f) => f.slice(5, -3)));
      }
      const s = staticRoutes[p];
      if (s) return serveAsset(req, s[0], s[1], 0);
      return new Response("not found", { status: 404 });
      };
      if (!perfOn()) return run();
      const t0 = performance.now();
      try { return await run(); }
      finally { perfTime(`http ${req.method} ${routeKey(new URL(req.url).pathname)}`, performance.now() - t0); }
    },

    websocket: {
      open(ws) {
        const proj = getProject(ws.data.projectId);
        if (!proj) { ws.close(4004, "project not found"); return; }
        // A terminal authenticates at upgrade; watch the session so sign-out or
        // a password change ends it now rather than at the next reconnect.
        const token = ws.data.token;
        const expired = () => authEnabled() && !!token && !sessionValid(token);
        const closeForAuth = () => {
          ws.data.stopAuth?.();
          try { ws.close(4401, "signed out"); } catch {}
          ws.data.term?.kill();
        };
        const unwatch = subscribeSession(token, closeForAuth);
        const authTimer = setInterval(() => { if (expired()) closeForAuth(); }, 25_000);
        ws.data.stopAuth = () => { unwatch(); clearInterval(authTimer); };
        if (expired()) { closeForAuth(); return; }
        // a stopped VM gets a code the page can offer to start it on, rather
        // than the CLI's error text (checked from the row: the project list
        // keeps it in step with the VM). A stop/start in progress is transient:
        // let the page retry instead of giving up as if the VM were stopped.
        if (proj.state === "stopped") { ws.close(4010, "the VM is stopped"); return; }
        if (proj.state === "stopping" || proj.state === "starting") {
          ws.close(1013, `the VM is ${proj.state}`); return;
        }
        let term: TerminalHandle;
        try {
          // Opening a terminal always shows the newest output: leave tmux copy
          // mode (left active by a phone swipe when the tab closed) before
          // attaching. -A attaches to the existing session (creating it only if
          // missing) — never a second session. -D detaches any other client on
          // attach, so orphaned clients (e.g. a browser tab closed without a
          // clean detach) don't pile up mirroring the same session and fighting
          // over its size. -c starts a newly created session in the workdir.
          term = driver.terminal(
            refFor(proj.name),
            ["sh", "-c",
              `tmux copy-mode -q -t "$1" 2>/dev/null || true; exec tmux new-session -A -D -s "$1" -c "$2"`,
              "sh", config.tmuxSession, config.guestWorkdir],
            { cols: ws.data.cols, rows: ws.data.rows },
          );
        } catch (e) {
          console.error(`terminal ${proj.name}: ${e instanceof Error ? e.message : e}`);
          noteConnectionFailure(proj.id, refFor(proj.name));
          try { ws.close(1013, "the VM did not answer"); } catch {}
          return;
        }
        const openedAt = Date.now();
        let gotOutput = false;
        let okNoted = false;
        term.onData((chunk) => {
          gotOutput = true;
          if (!okNoted) { okNoted = true; noteConnectionOk(proj.id, refFor(proj.name)); }
          ws.send(chunk);
        });
        term.onExit((info) => {
          // A connection error (or an immediate exit with no output) is the
          // guest not answering, not tmux finishing: 1013 tells the page to
          // reconnect on its own, and health tracking schedules recovery.
          ws.data.stopAuth?.();
          const failed = !!info?.error && info.error !== "closed";
          const quick = failed || (!gotOutput && Date.now() - openedAt < 1_500);
          if (quick && proj.state === "running") noteConnectionFailure(proj.id, refFor(proj.name));
          try { ws.close(quick ? 1013 : 1000, quick ? "the VM did not answer" : "terminal closed"); } catch {}
        });
        ws.data.term = term;
      },
      message(ws, msg) {
        const term = ws.data.term;
        if (!term) return;
        if (typeof msg === "string") {
          try {
            const ctl = JSON.parse(msg);
            if (ctl.type === "resize") term.resize(ctl.cols, ctl.rows);
          } catch {}
          return;
        }
        // Keystrokes and pastes are terminal use: mark the project as last
        // used at most once a second so typing does not write per character.
        if (msg.byteLength > 0) {
          const now = Date.now();
          if (now - (ws.data.lastUsedMark ?? 0) >= 1_000) {
            ws.data.lastUsedMark = now;
            markProjectUsed(ws.data.projectId);
          }
        }
        term.write(msg);
      },
      close(ws) {
        ws.data.stopAuth?.();
        ws.data.term?.kill(); // detaches this client; tmux session lives on in the VM
      },
    },
  });

  console.log(`sadbox supervisor: http://localhost:${server.port}`);
  return server;
}
