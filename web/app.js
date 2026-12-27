const $ = (s) => document.querySelector(s);
// Real links, not window.open: mobile browsers block popups in ways that
// depend on the gesture, and an <a> always works.
const terminalHref = (id, name) => `/terminal?id=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`;
const editorHref = (id, name) => `/editor?id=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`;
// a terminal tab that resumes one conversation: the terminal page does the
// POST before it connects, so a stopped VM is started first (no popup races)
const sessionHref = (id, name, tool, sessionId) =>
  `${terminalHref(id, name)}&tool=${encodeURIComponent(tool)}&session=${encodeURIComponent(sessionId)}`;

// A native <dialog> sits in the top layer, but mobile browsers still let the
// page behind it scroll. Lock the page while any dialog is open, keeping the
// scroll position to restore on close.
let modalLocks = 0;
let modalScrollY = 0;
function lockPageForModal() {
  if (modalLocks++ > 0) return;
  modalScrollY = window.scrollY;
  document.documentElement.classList.add("modal-open");
  document.body.classList.add("modal-open");
  document.body.style.top = `-${modalScrollY}px`;
}
function unlockPageForModal() {
  if (modalLocks === 0 || --modalLocks > 0) return;
  document.documentElement.classList.remove("modal-open");
  document.body.classList.remove("modal-open");
  document.body.style.top = "";
  window.scrollTo(0, modalScrollY);
}
for (const d of document.querySelectorAll("dialog")) {
  d.addEventListener("toggle", () => { if (d.open) lockPageForModal(); else unlockPageForModal(); });
}
// A 4 s refresh should not rebuild a panel whose HTML is identical (S-05).
function setHtml(el, html) {
  if (!el || el.__sadboxHtml === html) return false;
  el.__sadboxHtml = html;
  el.innerHTML = html;
  return true;
}
// A couple of endpoints are read by several parts of the page at once (the nav
// tree and the projects list both ask for /api/projects; the card and the nav
// both ask for pending approvals). Share one answer for two seconds, and drop
// it after any change (Q-05).
const apiCache = new Map();
const API_CACHE_MS = 2_000;
const API_CACHEABLE = new Set(["/api/projects", "/api/net/pending"]);
const api = async (path, opts = {}) => {
  // timeoutMs keeps a hung request (a slow probe, a stalled proxy) from
  // holding up the page's refresh loop forever
  const { timeoutMs, signal, ...rest } = opts;
  const method = rest.method || "GET";
  const cacheable = method === "GET" && API_CACHEABLE.has(path) && !rest.body;
  if (cacheable) {
    const hit = apiCache.get(path);
    if (hit && Date.now() - hit.at < API_CACHE_MS) return hit.data;
  }
  const r = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...rest,
    signal: signal ?? (timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined),
    body: rest.body ? JSON.stringify(rest.body) : undefined,
  });
  if (r.status === 401) { // session ended — back to the login page, then return here
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
    return new Promise(() => {});
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  if (cacheable) apiCache.set(path, { at: Date.now(), data });
  else if (method !== "GET") apiCache.clear(); // an action may have changed what they would read
  return data;
};

let vaultCache = [];    // every vault item (a variable with its value, a secret without)
let projectNames = {};  // id → name, for showing which projects use an item

// ---- side nav routing ----
// hashes: #projects (list) · #vaults · #project/<id> (detail)
let detailTimer = null;
let openCreateNext = false; // set by the Home CTA so #projects opens the create form

// ---- mobile navigation drawer ----
function setNav(open) {
  document.body.classList.toggle("nav-open", open);
  $("#nav-toggle")?.setAttribute("aria-expanded", String(open));
}
$("#nav-toggle").onclick = () => setNav(!document.body.classList.contains("nav-open"));
$("#nav-close").onclick = () => setNav(false);
$("#nav-scrim").onclick = () => setNav(false);
$("#sidenav").addEventListener("click", (e) => { if (e.target.closest("a")) setNav(false); });

// ---- collapsible sidebar (a narrow icon rail on wide screens) ----
// The choice is remembered per browser; narrow screens ignore it and keep the
// slide-out drawer instead.
const NAV_RAIL_KEY = "sadbox.nav-rail";
function setRail(on) {
  document.body.classList.toggle("nav-rail", on);
  const b = $("#nav-collapse");
  if (!b) return;
  const label = on ? "Expand navigation" : "Collapse navigation";
  b.setAttribute("aria-expanded", String(!on));
  b.setAttribute("aria-label", label);
  b.dataset.tip = label;
  b.textContent = on ? "»" : "«";
  try { localStorage.setItem(NAV_RAIL_KEY, on ? "1" : "0"); } catch {}
}
$("#nav-collapse").onclick = () => setRail(!document.body.classList.contains("nav-rail"));
try { if (localStorage.getItem(NAV_RAIL_KEY) === "1") setRail(true); } catch {}

// ---- collapsed rail: name the icon under the pointer ----
// Labels are hidden in the icon rail. A fixed bubble outside the sidebar (so
// the project list's scroller cannot clip it) names the item on hover. Names
// live in data-tip rather than title, so the browser draws no native tooltip
// on top of it.
const navTip = $("#nav-tip");
let navTipFor = null;
const railMode = () =>
  document.body.classList.contains("nav-rail") && matchMedia("(min-width: 861px)").matches;
function hideNavTip() {
  navTipFor = null;
  navTip.hidden = true;
}
function showNavTip(el) {
  const always = el.classList.contains("nav-collapse");
  if ((!always && !railMode()) || navTipFor === el) return;
  const label = el.dataset.tip;
  if (!label) return;
  navTipFor = el;
  navTip.textContent = label;
  navTip.hidden = false;
  const r = el.getBoundingClientRect();
  navTip.style.left = `${Math.round(r.right + 8)}px`;
  navTip.style.top = `${Math.round(r.top + r.height / 2)}px`;
}
$("#sidenav").addEventListener("pointerover", (e) => {
  const item = e.target.closest?.(".nav-item, .nav-sub, .nav-collapse");
  if (item) showNavTip(item);
});
$("#sidenav").addEventListener("pointerout", (e) => {
  const item = e.target.closest?.(".nav-item, .nav-sub, .nav-collapse");
  if (!item || item.contains(e.relatedTarget)) return;
  hideNavTip();
});
$("#sidenav").addEventListener("pointerleave", hideNavTip);
$("#sidenav").addEventListener("scroll", hideNavTip, true);
addEventListener("resize", hideNavTip);

// ---- app tooltips vs the browser's own ----
// `.has-tip` draws the app's tooltip from data-tip. A native title on the same
// element, or inherited from an ancestor, would draw a second one on top, so
// take any title away while the app tooltip is up and restore it afterwards.
const tipTitles = new WeakMap();
document.addEventListener("mouseover", (e) => {
  const tip = e.target.closest?.(".has-tip");
  if (!tip) return;
  for (let n = tip; n && n !== document.body; n = n.parentElement) {
    if (n.hasAttribute("title") && !tipTitles.has(n)) {
      tipTitles.set(n, n.getAttribute("title"));
      n.removeAttribute("title");
    }
  }
});
document.addEventListener("mouseout", (e) => {
  const tip = e.target.closest?.(".has-tip");
  if (!tip || tip.contains(e.relatedTarget)) return;
  for (let n = tip; n && n !== document.body; n = n.parentElement) {
    if (tipTitles.has(n)) {
      n.setAttribute("title", tipTitles.get(n));
      tipTitles.delete(n);
    }
  }
});

// A path only gets the tooltip (and the help cursor) when the value is actually
// cut off; one that fits is just text. Measure now and whenever the card resizes.
function refreshTruncTips(root = document) {
  for (const el of root.querySelectorAll(".trunc")) {
    const val = el.firstElementChild;
    el.classList.toggle("is-truncated", !!val && val.scrollWidth > val.clientWidth);
  }
}
if ("ResizeObserver" in window) {
  const detailBodyEl = document.getElementById("detail-body");
  if (detailBodyEl) new ResizeObserver(() => refreshTruncTips(detailBodyEl)).observe(detailBodyEl);
}
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  setNav(false);
  document.querySelectorAll(".menu-wrap.open").forEach((w) => {
    w.classList.remove("open");
    w.querySelector("[data-menu-toggle]")?.setAttribute("aria-expanded", "false");
  });
});

// A tab that comes back (or a machine that slept) refreshes at once instead of
// waiting for the next poll, and re-fetches the nav after the network returns.
document.addEventListener("visibilitychange", () => {
  const m = location.hash.match(/^#project\/([\w-]+)$/);
  if (document.hidden) { closeLive(); return; } // stop sampling an unseen VM
  if (m) startLive(m[1]);
  if (m && lastDetail?.id === m[1]) renderDetail(m[1]).catch(() => {});
  refreshNavTree(); // the polls were paused while hidden
  if (!$("#view-home").hidden) refreshServiceStatus();
});
addEventListener("online", () => {
  const m = location.hash.match(/^#project\/([\w-]+)$/);
  if (m) renderDetail(m[1]).catch(() => {});
  refreshNavTree();
});

// The detail view polls itself rather than running on a fixed interval: the
// next request starts only after the last one answered, so a slow VM probe
// never stacks requests (which is what made a busy VM look dead).
function stopDetailPolling() {
  if (detailTimer) { clearTimeout(detailTimer); detailTimer = null; }
}
function startDetailPolling(id) {
  stopDetailPolling();
  if (liveProject === id) return; // the live stream pushes changes (A-04)
  const tick = async () => {
    if (location.hash !== `#project/${id}`) { detailTimer = null; return; }
    if (!document.hidden) await renderDetail(id).catch(() => {});
    if (location.hash === `#project/${id}`) detailTimer = setTimeout(tick, 4000);
  };
  detailTimer = setTimeout(tick, 4000);
}

// ---- A-04: one live stream (SSE) per open project ----
// State changes arrive as they happen and resources are pushed every
// SADBOX_STATS_MIN_MS, so the page itself polls nothing while connected. If the
// stream cannot open, or drops for long, a 30 s poll keeps the page live.
let liveES = null;
let liveProject = null;
let liveRetry = null;
let liveDetailTimer = null;

function closeLive() {
  if (liveES) { try { liveES.close(); } catch {} liveES = null; }
  liveProject = null;
  if (liveRetry) { clearTimeout(liveRetry); liveRetry = null; }
  if (liveDetailTimer) { clearTimeout(liveDetailTimer); liveDetailTimer = null; }
}

/** Re-fetch the (heavier) details once when the VM's state changed. */
function scheduleDetailRefresh(id) {
  if (liveDetailTimer) clearTimeout(liveDetailTimer);
  liveDetailTimer = setTimeout(() => {
    liveDetailTimer = null;
    if (liveProject === id && !document.hidden) renderDetail(id).catch(() => {});
  }, 250);
}

/** The fallback: poll every 30 s while no stream is open. */
function fallbackPoll(id) {
  if (liveRetry) return;
  const tick = async () => {
    liveRetry = null;
    if (liveProject !== id || location.hash !== `#project/${id}`) return;
    if (!document.hidden) {
      await pollResources(id).catch(() => {});
      // the header and actions too: a state change during a long outage
      await renderDetail(id).catch(() => {});
    }
    if (liveProject === id) liveRetry = setTimeout(tick, 30_000);
  };
  liveRetry = setTimeout(tick, 30_000);
}

function startLive(id) {
  closeLive();
  liveProject = id;
  const es = new EventSource(`/api/projects/${id}/live`);
  liveES = es;
  es.onopen = () => {
    if (liveProject !== id) return;
    if (liveRetry) { clearTimeout(liveRetry); liveRetry = null; }
    stopDetailPolling();
    if (resourceTimer) { clearInterval(resourceTimer); resourceTimer = null; }
  };
  es.onerror = () => { if (liveProject === id) fallbackPoll(id); };
  es.onmessage = (e) => {
    if (liveProject !== id) return;
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type === "resources") applyResources(id, ev);
    else if (ev.type === "state") scheduleDetailRefresh(id);
    else if (ev.type === "connection") {
      if (lastResource) lastResource.connection = ev.connection;
      paintResourceGraph(lastResource);
      scheduleDetailRefresh(id);
    }
  };
  fallbackPoll(id); // covers a stream that never opens
}

function route() {
  if (location.hash === "#secrets") { location.replace("#vaults"); return; } // the page's old name
  setNav(false);
  // A view change starts at the top. Without this, clicking a project in the
  // sidebar while scrolled down a long page (Home, Help, or another project)
  // kept the old scroll offset, so the detail heading and actions were above
  // the viewport — it looked as if the page had not opened until a reload.
  window.scrollTo(0, 0);
  const hash = location.hash.slice(1);
  const [head, arg] = hash.split("/");
  stopDetailPolling();
  if (!(head === "project" && arg)) { closeNet(); closeLive(); }

  const detail = head === "project" && arg;
  if (!detail && sessionsDlg?.open) sessionsDlg.close(); // the list belongs to a project
  if (notifyDlg?.open) notifyDlg.close(); // project notification settings belong to the old page
  const isProjects = head === "projects";
  const isVaults = head === "vaults";
  const isSettings = head === "settings";
  const isAgents = head === "agents";
  const isHelp = head === "help";
  const isHome = !detail && !isProjects && !isVaults && !isSettings && !isAgents && !isHelp; // default / #home / unknown

  $("#view-home").hidden = !isHome;
  $("#view-projects").hidden = !isProjects;
  $("#view-vaults").hidden = !isVaults;
  $("#view-settings").hidden = !isSettings;
  $("#view-agents").hidden = !isAgents;
  $("#view-help").hidden = !isHelp;
  $("#view-detail").hidden = !detail;

  const activeNav = isVaults ? "vaults" : isSettings ? "settings" : isAgents ? "agents" : isHelp ? "help"
    : (isProjects || detail) ? "projects" : "home";
  document.querySelectorAll(".nav-item").forEach((a) =>
    a.classList.toggle("active", a.dataset.view === activeNav));

  if (isVaults) refreshVault();
  else if (isAgents) refreshAgents();
  else if (isSettings) loadSettings();
  else if (detail) openDetail(arg);
  else if (isProjects) {
    refreshProjects();
    if (openCreateNext) { openCreateNext = false; openCreateForm(); } else closeCreateForm();
  }
  else if (isHome) refreshServiceStatus();
  else if (isHelp) { window.scrollTo({ top: 0, left: 0 }); syncHelpToc(); }
  refreshNavTree();
}
addEventListener("hashchange", route);
const showView = (v) => { location.hash = v; };

// ---- help: jump to a section and keep the page nav in step while scrolling ----
const helpSections = () => [...document.querySelectorAll(".help-card[id]")];
const helpJump = (id) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
function syncHelpToc() {
  const view = $("#view-help");
  if (!view || view.hidden) return;
  let current = null;
  // the sticky nav covers the top of the viewport; a section is current once
  // its heading has passed just below it
  for (const s of helpSections()) if (s.getBoundingClientRect().top <= 90) current = s.id;
  document.querySelectorAll(".help-toc [data-help-jump]").forEach((b) =>
    b.classList.toggle("on", b.dataset.helpJump === current));
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-help-jump]");
  if (!b) return;
  e.preventDefault();
  helpJump(b.dataset.helpJump);
});
addEventListener("scroll", syncHelpToc, { passive: true });

// ---- agents: logins sadbox keeps, history per project id ----
const TOOL_NAMES = { claude: "Claude Code", omp: "omp", opencode: "opencode" };
const agentWhen = (v) => {
  if (v == null) return "—";
  const d = typeof v === "number" ? new Date(v) : new Date(String(v).includes("T") ? v : v.replace(" ", "T") + "Z");
  return d.toLocaleString();
};
const inHours = (ms) => {
  const h = (ms - Date.now()) / 36e5;
  return h < 0 ? "expired" : h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`;
};
async function refreshAgents() {
  let a;
  try { a = await api("/api/agents"); } catch (e) {
    $("#agents-logins").innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return;
  }
  const settings = a.settings || [];
  $("#agents-settings").innerHTML = settings.length ? settings.map((s) => `
    <div class="vitem-card">
      <div class="vrow">
        <span class="sec-name">${escapeHtml(TOOL_NAMES[s.tool] || s.tool)}</span>
        <span class="tbadge">${s.files.map((f) => escapeHtml(f)).join(" · ")}</span>
        <span class="vactions">
          <button type="button" class="mini danger" data-forget-settings="${escapeHtml(s.tool)}">Forget</button>
        </span>
      </div>
      <div class="vrow hint">
        from ${s.fromProject ? `<a class="pchip" href="#projects">${escapeHtml(s.fromProject)}</a>` : "—"} · ${escapeHtml(agentWhen(s.capturedAt))} · ${fmtBytes(s.bytes)}
      </div>
    </div>`).join("")
    : `<div class="empty">No settings yet — change a model, theme or other preference in any VM and it is kept within a minute.</div>`;
  $("#agents-logins").innerHTML = a.logins.length ? a.logins.map((l) => `
    <div class="vitem-card">
      <div class="vrow">
        <span class="sec-name">${escapeHtml(TOOL_NAMES[l.tool] || l.tool)}</span>
        <span class="tbadge">${escapeHtml(l.provider)}</span>
        <span class="dbadge ${l.shared === "placeholders" ? "proxy" : "fetch"}">${l.shared === "placeholders" ? "kept by sadbox · placeholders in VMs" : "API key · copied into VMs"}</span>
        <span class="vactions">
          ${l.kind === "oauth" ? `<button type="button" class="mini" data-refresh-login>Refresh now</button>` : ""}
          <button type="button" class="mini danger" data-forget="${escapeHtml(l.tool)}/${escapeHtml(l.provider)}">Forget</button>
        </span>
      </div>
      <div class="vrow hint">
        from ${l.fromProject ? `<a class="pchip" href="#projects">${escapeHtml(l.fromProject)}</a>` : "—"} · ${escapeHtml(agentWhen(l.capturedAt))}
        ${l.kind === "oauth" && l.expiresAt ? ` · access token valid for ${inHours(l.expiresAt)}, refreshed by sadbox ahead of time${l.refreshedAt ? ` (last ${escapeHtml(agentWhen(l.refreshedAt))})` : ""}` : ""}
      </div>
      ${l.status ? `<div class="vrow login-bad">⚠ ${escapeHtml(l.status)}</div>` : ""}
    </div>`).join("")
    : `<div class="empty">No logins yet — log in to an agent in any VM and it shows up here within half a minute.</div>`;
  $("#agents-history").innerHTML = a.history.length ? a.history.map((h) => {
    const live = a.liveKeys.includes(h.key);
    const legacy = h.legacy
      ? `<span class="tbadge" data-tip="From before history was keyed by project id; it moves to this project's id on its next rebuild or destroy">legacy</span>`
      : "";
    return `
    <div class="vitem-card">
      <div class="vrow">
        <span class="sec-name">${escapeHtml(h.name)}</span>
        ${legacy}
        ${live ? `<span class="dbadge fetch">mounted</span>` : `<span class="tbadge">no project</span>`}
        <span class="hint">${h.tools.map((t) => `${escapeHtml(TOOL_NAMES[t.tool] || t.tool)} ${fmtBytes(t.bytes)}`).join(" · ")}</span>
        <span class="vactions">
          <button type="button" class="mini danger" data-del-history="${escapeHtml(h.key)}" data-del-history-name="${escapeHtml(h.name)}" ${live ? `disabled title="Destroy the project first — its VM has this mounted"` : ""}>Delete</button>
        </span>
      </div>
      <div class="vrow hint">${fmtBytes(h.bytes)} · last changed ${escapeHtml(agentWhen(h.updatedAt))}</div>
    </div>`;
  }).join("") : `<div class="empty">None kept yet.</div>`;
}
$("#view-agents").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const status = $("#agents-status");
  try {
    if (b.dataset.forget) {
      const [tool, provider] = b.dataset.forget.split("/");
      const what = tool === "claude"
        ? "Every VM's Claude placeholders stop working; log in again in any VM to give sadbox a new login."
        : "VMs that already have this key keep it; new VMs won't get it.";
      if (!(await sadboxConfirm(`Forget the ${TOOL_NAMES[tool] || tool} login (${provider})? ${what}`, {
        title: "Forget agent login", confirmText: "Forget", danger: true,
      }))) return;
      await api(`/api/agents/logins/${encodeURIComponent(tool)}/${encodeURIComponent(provider)}`, { method: "DELETE" });
    } else if (b.dataset.forgetSettings) {
      const tool = b.dataset.forgetSettings;
      if (!(await sadboxConfirm(`Forget the shared ${TOOL_NAMES[tool] || tool} settings? VMs that already have them keep them; new VMs start with the base image defaults until you change a setting again.`, {
        title: "Forget agent settings", confirmText: "Forget", danger: true,
      }))) return;
      await api(`/api/agents/settings/${encodeURIComponent(tool)}`, { method: "DELETE" });
    } else if (b.dataset.delHistory) {
      const key = b.dataset.delHistory, name = b.dataset.delHistoryName || key;
      if (!(await sadboxConfirm(`Delete the agents' conversation history kept for "${name}"? This cannot be undone.`, {
        title: "Delete conversation history", confirmText: "Delete", danger: true,
      }))) return;
      await api(`/api/agents/history/${encodeURIComponent(key)}`, { method: "DELETE" });
    } else if (b.hasAttribute("data-refresh-login")) {
      status.textContent = "Refreshing…";
      const r = await api("/api/agents/claude/refresh", { method: "POST" });
      status.textContent = r.ok ? "Claude login refreshed." : "The refresh did not work — see the login above.";
    }
    await refreshAgents();
  } catch (err) { status.textContent = err.message; }
});
$("#agents-apply").onclick = async () => {
  const status = $("#agents-status");
  status.textContent = "Copying into running VMs…";
  try {
    const r = await api("/api/agents/apply", { method: "POST" });
    status.textContent = r.length
      ? r.map((x) => `${x.project}: ${x.error ? `failed (${x.error})` : x.wrote.length ? x.wrote.join(", ") : "already current"}`).join(" · ")
      : "No VM is running.";
  } catch (e) { status.textContent = e.message; }
};
$("#agents-settings-apply").onclick = async () => {
  const status = $("#agents-settings-status");
  status.textContent = "Copying settings into running VMs…";
  try {
    const r = await api("/api/agents/settings/apply", { method: "POST" });
    status.textContent = r.length
      ? r.map((x) => `${x.project}: ${x.error ? `failed (${x.error})` : x.wrote.length ? x.wrote.join(", ") : "already current"}`).join(" · ")
      : "No VM is running.";
  } catch (e) { status.textContent = e.message; }
};

// ---- container service status (home page) ----
// Every VM operation goes through the backend's service; when it is down,
// start / rebuild / destroy all fail, so say so up front and how to fix it.
async function refreshServiceStatus() {
  const el = $("#svc-status");
  let s;
  try {
    s = await api("/api/system/status");
  } catch (e) {
    s = { running: false, error: `could not ask sadbox: ${e.message}` };
  }
  el.hidden = false;
  el.classList.toggle("down", !s.running);
  const sadbox = s.sadboxVersion ? `sadbox v${escapeHtml(s.sadboxVersion)}` : "";
  if (s.running) {
    const vms = s.containersTotal != null ? `${s.containersRunning ?? 0} of ${s.containersTotal} VMs running` : "";
    const meta = [sadbox, s.version ? `container v${escapeHtml(s.version)}` : "", vms].filter(Boolean).join(" · ");
    el.innerHTML = `<span class="dot running"></span><b>Container service running</b>
      <span class="svc-meta">${meta}</span>`;
    return;
  }
  el.innerHTML = `<h3><span class="dot down"></span>Container service is not running</h3>
    <p>${escapeHtml(s.error || "unknown error")}</p>
    ${s.fix ? `<p>Start it from a terminal on this machine: <code>${escapeHtml(s.fix)}</code></p>` : ""}
    <p class="svc-meta">${sadbox ? `${sadbox} · ` : ""}Until it is back, projects cannot be started, stopped, rebuilt or destroyed.</p>`;
}

// ---- nested project list in the sidebar ----
async function refreshNavTree() {
  const [projects, pending] = await Promise.all([
    api("/api/projects").catch(() => []),
    api("/api/net/pending").catch(() => ({})),
  ]);
  const cur = location.hash.slice(1).split("/");
  const activeId = cur[0] === "project" ? cur[1] : null;
  $("#nav-projects").innerHTML = projects.map((p) => {
    const state = p.state;
    const n = pending[p.id] || 0;
    const badge = n ? `<span class="nav-badge" title="${n} request(s) awaiting approval">${n}</span>` : "";
    return `<li><a href="#project/${p.id}" class="nav-sub ${p.id === activeId ? "active" : ""}" data-tip="${escapeHtml(p.name)}">
      <span class="dot ${state}"></span>${p.name}${badge}</a></li>`;
  }).join("");
}

/** Update one project's approval badge in place, without re-fetching the list
 *  (the network stream already knows the count). */
function setNavBadge(id, n) {
  const link = document.querySelector(`#nav-projects a[href="#project/${id}"]`);
  if (!link) return;
  let badge = link.querySelector(".nav-badge");
  if (!n) { badge?.remove(); return; }
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "nav-badge";
    badge.title = "request(s) awaiting approval";
    link.appendChild(badge);
  }
  badge.textContent = String(n);
}

// ---- vault (docs/research/12) ----
// An item is a variable (value shown) or a secret (hidden until the eye icon
// asks for it), typed string / number / json, and used by a VM either via the
// proxy (the VM holds a placeholder; the proxy swaps in the value on requests
// to the item's hosts) or fetched at runtime. Hosts are shown as chips;
// ✕ removes one, "+ host" adds one.
const SECRET_PRESETS = {
  github: { name: "GITHUB_TOKEN", hosts: ["api.github.com", "github.com", "uploads.github.com"] },
  anthropic: { name: "ANTHROPIC_API_KEY", hosts: ["api.anthropic.com"] },
  openai: { name: "OPENAI_API_KEY", hosts: ["api.openai.com"] },
  deepseek: { name: "DEEPSEEK_API_KEY", hosts: ["api.deepseek.com"] },
  openrouter: { name: "OPENROUTER_API_KEY", hosts: ["openrouter.ai"] },
  xai: { name: "XAI_API_KEY", hosts: ["api.x.ai"] },
};

function modeBadges(s) {
  const mode = s.mode === "proxy"
    ? `<span class="dbadge proxy" title="The VM holds a placeholder; the proxy swaps in the real value">via proxy</span>`
    : `<span class="dbadge fetch" title="Nothing in the VM; the app fetches it at runtime">fetch at runtime</span>`;
  const env = s.inEnv ? `<span class="dbadge env" title="Also written into the VM's env file — readable inside the VM">+ env file</span>` : "";
  const ask = s.mode === "fetch" && s.askOnFetch ? `<span class="dbadge ask" title="Each fetch waits for your approval">asks first</span>` : "";
  const where = s.mode === "proxy"
    ? (s.swapUrl ? `<span class="dbadge env" title="Also swapped in the URL">+ url</span>` : "")
      + (s.swapBody ? `<span class="dbadge env" title="Also swapped in request bodies">+ body</span>` : "")
    : "";
  return mode + where + env + ask;
}
const kindBadge = (s) => `<span class="kbadge ${s.kind}">${s.kind}</span><span class="tbadge">${s.type}</span>`;

function bindingChips(s) {
  if (s.mode !== "proxy" && !(s.bindings || []).length) return "";
  const now = Date.now();
  const chips = (s.bindings || []).map((b) => {
    const expired = b.expires_at && Date.parse(b.expires_at) <= now;
    const spec = `${b.method ? `${escapeHtml(b.method)} ` : ""}${escapeHtml(b.host)}${b.path ? escapeHtml(b.path) : ""}`
      + (b.header ? ` <span class="bnote">${escapeHtml(b.header)}</span>` : "")
      + (b.expires_at ? ` <span class="bnote">${expired ? "expired" : `until ${fmtClock(Date.parse(b.expires_at))}`}</span>` : "");
    return `<span class="bchip${expired ? " expired" : ""}">${spec}<button type="button" class="link-del"
      data-unbind="${s.id}" data-bid="${b.id}" title="Stop sending ${escapeHtml(s.name)} to ${escapeHtml(b.host)}">✕</button></span>`;
  }).join("");
  const none = (s.bindings || []).length ? "" : `<span class="bnote">no hosts — every use asks first</span>`;
  return `<div class="bindings">${chips}${none}
    <button type="button" class="link-add" data-bind-open="${s.id}">+ host</button>
    <form class="bind-add" data-bind="${s.id}" hidden>
      <select name="method"><option value="">any</option><option>GET</option><option>POST</option><option>PUT</option><option>PATCH</option><option>DELETE</option></select>
      <input name="host" required placeholder="api.example.com or *.example.com/v1/*">
      <button type="submit">add</button>
    </form>
  </div>`;
}

/** "api.github.com/repos/*" → { host: "api.github.com", path: "/repos/*" } */
function parseBinding(spec) {
  const t = spec.trim().replace(/^https?:\/\//, "");
  const i = t.indexOf("/");
  return i < 0 ? { host: t } : { host: t.slice(0, i), path: t.slice(i) };
}
const parseHosts = (text) => String(text || "").split(/[\s,]+/).filter(Boolean).map(parseBinding);

/** Clicks on host chips / "+ host" forms inside `root`; `after` re-renders. */
function wireBindings(root, after) {
  root.addEventListener("click", async (e) => {
    const open = e.target.closest("[data-bind-open]");
    if (open) {
      const f = open.parentElement.querySelector("form.bind-add");
      f.hidden = !f.hidden;
      if (!f.hidden) f.elements["host"].focus();
      return;
    }
    const del = e.target.closest("[data-unbind]");
    if (!del) return;
    e.stopPropagation();
    try {
      await api(`/api/vault/${del.dataset.unbind}/bindings/${del.dataset.bid}`, { method: "DELETE" });
      await after();
    } catch (err) { await sadboxAlert(err.message); }
  });
  root.addEventListener("submit", async (e) => {
    const f = e.target.closest("form.bind-add");
    if (!f) return;
    e.preventDefault();
    try {
      await api(`/api/vault/${f.dataset.bind}/bindings`, {
        // (f.method is the form's own method; the select is f.elements)
        method: "POST", body: { ...parseBinding(f.elements["host"].value), method: f.elements["method"].value || undefined },
      });
      await after();
    } catch (err) { await sadboxAlert(err.message); }
  });
}

// a secret's value, once revealed, until hidden again (or 30 s pass)
const revealed = new Map(); // id → value
// a proxy item's placeholder is not secret, but it is token-shaped; show it
// only when asked, like the value beside it
const revealedPlaceholders = new Map(); // id → true
const MASK = "••••••••";

function valueCell(s) {
  if (s.kind === "variable") return `<code class="vval">${escapeHtml(s.value ?? "")}</code>`;
  const shown = revealed.has(s.id);
  return `<code class="vval${shown ? "" : " masked"}">${shown ? escapeHtml(revealed.get(s.id)) : MASK}</code>
    <button type="button" class="mini eye" data-reveal="${s.id}" title="${shown ? "Hide" : "Reveal (logged)"}">${shown ? "🙈" : "👁"}</button>`;
}

function projectChips(s) {
  if (!s.projectIds.length) return `<span class="bnote">no project can use it</span>`;
  return s.projectIds.map((id) => `<a class="pchip" href="#project/${id}">${escapeHtml(projectNames[id] || id)}</a>`).join("");
}
/** "my-app, other-app" — the label that tells two GITHUB_TOKENs apart. */
function projectLabelOf(s) {
  if (!s.projectIds.length) return "";
  return s.projectIds.map((id) => projectNames[id] || id).join(", ");
}
/** What to show beside the name: its note (what it was made for), or — for an
 *  older item without one — the project(s) using it now. */
function itemForLabel(s) {
  return s.note || (s.projectIds.length ? `for ${projectLabelOf(s)}` : "");
}

// projects that may fetch an item without being asked (an approval answered
// with a window or "always"); ✕ takes that back
function grantChips(s) {
  if (s.mode !== "fetch" || !s.askOnFetch || !(s.fetchGrants || []).length) return "";
  return `<div class="vrow"><span class="hint">fetches without asking:</span> ${s.fetchGrants.map((g) =>
    `<span class="bchip">${escapeHtml(projectNames[g.projectId] || g.projectId)}
      <span class="bnote">${g.expiresAt ? `until ${fmtClock(Date.parse(g.expiresAt))}` : "always"}</span><button type="button" class="link-del"
      data-revoke="${s.id}" data-pid="${g.projectId}" title="Ask again next time">✕</button></span>`).join("")}</div>`;
}

async function loadProjectNames() {
  const list = await api("/api/projects").catch(() => []);
  projectNames = Object.fromEntries(list.map((p) => [p.id, p.name]));
  return list;
}

async function refreshVault() {
  [vaultCache] = await Promise.all([api("/api/vault"), loadProjectNames()]);
  renderVaultList();
  // keep ticks across a refresh (e.g. after making a new item from the form)
  const ticked = new Set([...document.querySelectorAll("#create-secrets input[name=secret]:checked")].map((c) => c.value));
  $("#create-secrets").innerHTML = vaultCache.length
    ? vaultCache.map((s) => {
        const label = itemForLabel(s);
        return `<label><input type="checkbox" name="secret" value="${s.id}"${ticked.has(s.id) ? " checked" : ""}>${escapeHtml(s.name)}` +
          (label ? ` <span class="hint">${escapeHtml(label)}</span>` : "") +
          ` <span class="hint">· ${s.kind}${s.mode === "proxy" ? ", via proxy" : ""}</span></label>`;
      }).join("")
    : `<span class="empty">none in the vault yet</span>`;
}

function renderVaultList() {
  const el = $("#vault-list");
  if (!el) return;
  el.innerHTML = vaultCache.length
    ? vaultCache.map((s) => `
      <div class="vitem-card" data-item="${s.id}">
        <div class="vrow">
          <span class="sec-name">${escapeHtml(s.name)}</span>${kindBadge(s)}${modeBadges(s)}
          ${itemForLabel(s) ? `<span class="vfor" title="The project it was made for, or the project(s) that may use it now">${escapeHtml(itemForLabel(s))}</span>` : ""}
          <span class="vactions">
            <button type="button" class="mini" data-edit-item="${s.id}">Edit</button>
            <button type="button" class="mini danger" data-del-item="${s.id}" data-name="${escapeHtml(s.name)}">Delete</button>
          </span>
        </div>
        <div class="vrow vvalue">${valueCell(s)}</div>
        <div class="vrow"><span class="hint">projects:</span> ${projectChips(s)}</div>
        ${grantChips(s)}
        ${bindingChips(s)}
      </div>`).join("")
    : `<div class="empty">The vault is empty. Add a variable or a secret to get started.</div>`;
}

const vaultList = $("#vault-list");
vaultList.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  try {
    if (b.dataset.reveal) {
      const id = b.dataset.reveal;
      if (revealed.has(id)) revealed.delete(id);
      else {
        revealed.set(id, (await api(`/api/vault/${id}/value`)).value);
        setTimeout(() => { revealed.delete(id); renderVaultList(); }, 30_000);
      }
      renderVaultList();
    } else if (b.dataset.revoke) {
      await api(`/api/vault/${b.dataset.revoke}/grants/${b.dataset.pid}`, { method: "DELETE" });
      await refreshVault();
    } else if (b.dataset.editItem) {
      openItemDialog(vaultCache.find((s) => s.id === b.dataset.editItem));
    } else if (b.dataset.delItem) {
      if (!(await sadboxConfirm(`Delete ${b.dataset.name} from the vault? Every project using it loses it.`, {
        title: "Delete vault item", confirmText: "Delete", danger: true,
      }))) return;
      await api(`/api/vault/${b.dataset.delItem}`, { method: "DELETE" });
      revealed.delete(b.dataset.delItem);
      await refreshVault();
    }
  } catch (err) { await sadboxAlert(err.message); }
});
wireBindings(vaultList, refreshVault);
$("#vault-new").onclick = () => openItemDialog(null);

// ---- the item dialog: create or edit ----
const vitem = $("#vitem");
const vform = $("#vitem-form");
let vitemEditing = null;      // the item being edited, or null for a new one
let vitemAfter = null;        // what else to re-render after a save (a project's dialog)

function syncItemForm() {
  const json = vform.type.value === "json";
  const secret = vform.kind.value === "secret";
  vform.value.hidden = json;
  vform.valueJson.hidden = !json;
  $("#vitem-eye").hidden = json || !secret;
  if (!json) vform.value.type = secret && !vform.value.dataset.shown ? "password" : "text";
  vform.value.inputMode = vform.type.value === "number" ? "decimal" : "text";
  const proxy = vform.mode.value === "proxy";
  vform.querySelector(".vitem-proxy").hidden = !proxy;
  vform.querySelector(".vitem-fetch").hidden = proxy;
}

async function openItemDialog(item, opts = {}) {
  vitemEditing = item;
  vitemAfter = opts.after || null;
  vform.reset();
  delete vform.value.dataset.shown;
  const editing = !!item;
  $("#vitem-title").textContent = editing ? `Edit ${item.name}` : "New vault item";
  $("#vitem-save").textContent = editing ? "Save" : "Create";
  $("#vitem-status").textContent = "";
  vform.elements["name"].value = item?.name ?? "";
  vform.elements["note"].value = item?.note ?? "";
  vform.kind.value = item?.kind ?? "secret";
  vform.type.value = item?.type ?? "string";
  vform.mode.value = item?.mode ?? "fetch";
  vform.askOnFetch.checked = item ? item.askOnFetch : true;
  vform.inEnv.checked = item?.inEnv ?? false;
  vform.swapUrl.checked = item?.swapUrl ?? false;
  vform.swapBody.checked = item?.swapBody ?? false;
  // a variable's value is known; a secret's is only replaced if a new one is typed
  const known = item?.kind === "variable" ? item.value ?? "" : "";
  vform.value.value = known; vform.valueJson.value = known;
  $("#vitem-keep").hidden = !(editing && item.kind === "secret");
  $("#vitem-hosts-now").textContent = editing && item.bindings.length
    ? `already: ${item.bindings.map((b) => b.host + (b.path || "")).join(", ")} — remove them on the vault page` : "";
  const projects = await loadProjectNames();
  const have = new Set(item?.projectIds ?? opts.projectIds ?? []);
  $("#vitem-projects").innerHTML = projects.length
    ? projects.map((p) => `<label><input type="checkbox" name="project" value="${p.id}" ${have.has(p.id) ? "checked" : ""}>${escapeHtml(p.name)}</label>`).join("")
    : `<span class="empty">no projects yet</span>`;
  syncItemForm();
  vitem.showModal();
}

vform.addEventListener("change", (e) => {
  // a new secret asks before each fetch by default, a new variable does not
  if (e.target.name === "kind" && !vitemEditing) vform.askOnFetch.checked = vform.kind.value === "secret";
  if (e.target.name === "type") {
    if (vform.type.value === "json") vform.valueJson.value = vform.value.value;
    else vform.value.value = vform.valueJson.value.trim() || vform.value.value;
  }
  syncItemForm();
});
$("#vitem-eye").onclick = () => {
  if (vform.value.dataset.shown) delete vform.value.dataset.shown; else vform.value.dataset.shown = "1";
  syncItemForm();
};
vform.addEventListener("click", (e) => {
  const b = e.target.closest("[data-preset]");
  if (!b) return;
  const p = SECRET_PRESETS[b.dataset.preset];
  vform.hosts.value = p.hosts.join(", ");
  if (!vform.elements["name"].value) vform.elements["name"].value = p.name;
});
$("#vitem-close").onclick = () => vitem.close();

vform.onsubmit = async (e) => {
  e.preventDefault();
  const status = $("#vitem-status");
  const value = vform.type.value === "json" ? vform.valueJson.value : vform.value.value;
  const fields = {
    name: vform.elements["name"].value.trim(), note: vform.elements["note"].value.trim(),
    kind: vform.kind.value, type: vform.type.value, mode: vform.mode.value,
    inEnv: vform.mode.value === "fetch" && vform.inEnv.checked, askOnFetch: vform.askOnFetch.checked,
    swapUrl: vform.swapUrl.checked, swapBody: vform.swapBody.checked,
  };
  const projectIds = [...vform.querySelectorAll("input[name=project]:checked")].map((c) => c.value);
  const hosts = fields.mode === "proxy" ? parseHosts(vform.hosts.value) : [];
  // an empty value is only "keep it" for a secret being edited
  const keep = vitemEditing?.kind === "secret" && value === "";
  if (!keep && value === "" && fields.type !== "string") { status.textContent = "a value is needed"; return; }
  if (!vitemEditing && value === "") { status.textContent = "a value is needed"; return; }
  status.textContent = "Saving…";
  try {
    if (!vitemEditing) {
      await api("/api/vault", { method: "POST", body: { ...fields, value, projectIds, bindings: hosts } });
    } else {
      const id = vitemEditing.id;
      // hosts first: switching to proxy needs one
      for (const b of hosts) await api(`/api/vault/${id}/bindings`, { method: "POST", body: b });
      await api(`/api/vault/${id}`, { method: "PATCH", body: { ...fields, ...(keep ? {} : { value }) } });
      await api(`/api/vault/${id}/projects`, { method: "PUT", body: { projectIds } });
      revealed.delete(id);
    }
    vitem.close();
    await refreshVault();
    if (vitemAfter) await vitemAfter();
  } catch (err) { status.textContent = err.message; }
};

// ---- projects ----
function skeletonCards(n) {
  const metaLines = () => Array.from({ length: 3 }, (_, i) =>
    `<span class="sk sk-line" style="width:${[85, 70, 55][i]}%;margin-bottom:6px"></span>`).join("");
  return Array.from({ length: n }, () =>
    `<div class="card skeleton">
      <h3><span class="sk sk-dot"></span><span class="sk sk-line" style="width:45%"></span></h3>
      <div class="meta">${metaLines()}</div>
      <div class="row">${Array.from({ length: 4 }, () => `<span class="sk sk-btn"></span>`).join("")}</div>
    </div>`).join("");
}

let projectsLoaded = false;
async function refreshProjects() {
  const el = $("#projects");
  if (!projectsLoaded) el.innerHTML = skeletonCards(3);
  let projects;
  try {
    projects = await api("/api/projects");
  } catch (e) {
    el.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`;
    return;
  }
  projectsLoaded = true;
  if (!projects.length) {
    el.innerHTML = `<div class="empty">No projects. Create one to get started.</div>`;
    return;
  }
  el.innerHTML = projects.map((p) => {
    const state = p.state;
    const gitLine = p.git_remote
      ? `<br>${p.source_path ? "remote" : p.source_kind === "workdir" ? "origin" : "cloned from"} ${escapeHtml(p.git_remote)}${p.has_git_token ? " 🔑" : ""}`
      : "";
    return `
    <div class="card" data-id="${p.id}">
      <h3><a href="#project/${p.id}"><span class="dot ${state}"></span>${p.name}</a></h3>
      <div class="meta">
        ${state} · ${p.image}${p.live?.address ? ` · ${p.live.address}` : ""}<br>
        ${p.source_path ? escapeHtml(p.source_path_display || p.source_path) + "<br>" : ""}${p.empty ? "empty VM — repositories cloned in it" : `branch ${escapeHtml(p.branch || `sadbox/${p.name}`)}`}${gitLine}${p.error ? `<br><span style="color:var(--bad)">${escapeHtml(p.error)}</span>` : ""}
      </div>
      <div class="row">
        <button data-details="${p.id}">Details</button>
        ${openButtonsHtml(p.id, p.name, state)}
      </div>
    </div>`;
  }).join("");
}

// What a Sync back did, in words
function syncSummary(r) {
  const review = r.kind === "git" ? `\n\nNothing was committed — review with 'git status' / 'git diff' in that folder and commit what you want.` : "";
  if (r.applied === "copied") {
    return `Synced into ${r.folder}${r.forced ? " (overwriting your changes there)" : ""} — its files now match the VM's workdir.${review}` +
      (r.changed ? `\n\n${r.changed}` : "");
  }
  if (r.applied === "current") {
    return `Already up to date — nothing has changed in the VM since the last sync.` + (r.note ? `\n\nNote: ${r.note}.` : "");
  }
  return `Nothing in ${r.folder} was changed: ${r.note}` +
    (r.blocking.length ? `:\n\n${r.blocking.map((f) => "  " + f).join("\n")}\n\nCommit, stash or move them and press Sync back again — or overwrite them with the VM's versions.` : "");
}
// ---- push: the folder on this machine → the VM's workdir ----
function pushSummary(r) {
  const env = r.excluded.length ? `\n\nNot pushed (env files never are): ${r.excluded.join(", ")}` : "";
  const odd = r.skipped.length ? `\n\nCould not push (line break in the name): ${r.skipped.length} file(s)` : "";
  if (r.applied === "copied") {
    return `Pushed ${r.changed.length} file${r.changed.length === 1 ? "" : "s"} from ${r.folder} into the VM${r.forced ? " (overwriting uncommitted changes there)" : ""}. ` +
      `They show up there as uncommitted changes.\n\n${r.changed.map((f) => "  " + f).join("\n")}${env}${odd}`;
  }
  if (r.applied === "current") return `Nothing to push — the VM already has the folder's files.${env}${odd}`;
  return `Nothing was pushed: these files have uncommitted changes in the VM, which the push would overwrite:\n\n` +
    `${r.blocking.map((f) => "  " + f).join("\n")}\n\nCommit or stash them in the VM and push again — or overwrite them with the folder's versions.${env}${odd}`;
}
function showSyncResult(container, html) {
  const out = container.querySelector(".sync-result");
  if (!out) return;
  out.innerHTML = html;
  out.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
async function runPush(id, container, force) {
  const r = await api(`/api/projects/${id}/push`, { method: "POST", body: { force } });
  const again = r.applied === "not-applied"
    ? `<button class="danger mini" data-push="${id}" data-force="1">Overwrite ${r.blocking.length} file${r.blocking.length === 1 ? "" : "s"} in the VM</button>`
    : "";
  showSyncResult(container, `<pre class="result">${escapeHtml(pushSummary(r))}</pre>${again}`);
}

/** Run a sync and show what it did under the project (with a way to force it
 *  when files in the folder were in the way). */
async function runSync(id, container, force) {
  const r = await api(`/api/projects/${id}/sync`, { method: "POST", body: { force } });
  const again = r.applied === "not-applied" && r.blocking.length
    ? `<button class="danger mini" data-sync="${id}" data-force="1">Overwrite ${r.blocking.length} file${r.blocking.length === 1 ? "" : "s"}</button>`
    : r.applied === "current" && r.note
      ? `<button class="mini" data-sync="${id}" data-force="1" title="Write the VM's files over the folder's again">Make the folder match the VM again</button>`
      : "";
  showSyncResult(container, `<pre class="result">${escapeHtml(syncSummary(r))}</pre>${again}`);
}

// Icons for the action buttons — drawn in the button's own colour
const svg = (body) => `<svg class="ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICON = {
  terminal: svg(`<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>`),
  editor: svg(`<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>`),
  push: svg(`<path d="M12 19V5"/><polyline points="5 12 12 5 19 12"/><line x1="5" y1="21" x2="19" y2="21"/>`),
  sync: svg(`<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>`),
  secrets: svg(`<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>`),
  rebuild: svg(`<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>`),
  bell: svg(`<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>`),
  stop: svg(`<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>`),
  start: svg(`<polygon points="7 5 19 12 7 19" fill="currentColor"/>`),
  edit: svg(`<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>`),
  destroy: svg(`<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>`),
  chevron: svg(`<polyline points="6 9 12 15 18 9"/>`),
};

// Stop / Start for a project's VM, by its state
const powerBusy = new Map(); // project id -> label, while a request is out
const caret = `<span class="caret" aria-hidden="true">${ICON.chevron}</span>`;

/** Terminal and Editor are views into a running VM. While it is not running
 *  they are disabled buttons, and the app's own tooltip (data-tip, drawn by
 *  tips.js for disabled controls) says to start the VM first. */
function startVmTip(what, state) {
  if (state === "starting") return `The VM is starting — the ${what} opens once it is running`;
  if (state === "stopping") return `The VM is stopping — start it again to open the ${what}`;
  return `Start the VM first to open the ${what}`;
}
function openButtonsHtml(id, name, state) {
  if (state !== "running") {
    return `<button class="btn" type="button" disabled data-tip="${startVmTip("terminal", state)}">${ICON.terminal}Terminal ↗</button>
      <button class="btn" type="button" disabled data-tip="${startVmTip("editor", state)}">${ICON.editor}Editor ↗</button>`;
  }
  return `<a class="btn" href="${terminalHref(id, name)}" target="_blank" rel="noopener">${ICON.terminal}Terminal ↗</a>
    <a class="btn" href="${editorHref(id, name)}" target="_blank" rel="noopener" title="Browse and edit the workdir">${ICON.editor}Editor ↗</a>`;
}

function notificationControl(d) {
  return `<button type="button" class="notify-btn tone-notify" data-notify-open="${d.id}" data-notify-name="${escapeHtml(d.name)}"
    title="Notification settings for this project" aria-label="Notification settings for this project">${ICON.bell}</button>`;
}

/** Sync back / Push to VM, grouped: both move work between the folder on this
 *  machine and the VM's workdir, so they share one button. */
function syncControl(d) {
  if (!d.sync_folder) return "";
  const push = d.state === "running"
    ? `<button type="button" role="menuitem" class="tone-connect" data-push="${d.id}">${ICON.push}Push to VM <span class="menu-sub">machine → VM</span></button>`
    : `<button type="button" role="menuitem" disabled title="Start the VM to push into it">${ICON.push}Push to VM <span class="menu-sub">VM is stopped</span></button>`;
  return `<div class="menu-wrap">
    <button type="button" class="tone-connect" data-menu-toggle aria-haspopup="menu" aria-expanded="false"
      title="Move work between the VM's workdir and its folder on this machine">${ICON.sync}Sync ${caret}</button>
    <div class="menu" role="menu">
      <button type="button" role="menuitem" class="tone-create" data-sync="${d.id}">${ICON.sync}Pull to local <span class="menu-sub">VM → machine</span></button>
      ${push}
    </div>
  </div>`;
}

function powerControl(d) {
  const busy = powerBusy.get(d.id) || (d.state === "starting" ? "Starting…" : d.state === "stopping" ? "Stopping…" : null);
  if (busy) return `<button disabled><span class="spinner"></span> ${busy}</button>`;
  if (d.state === "running") return `<div class="menu-wrap">
    <button type="button" class="tone-restore" data-menu-toggle aria-haspopup="menu" aria-expanded="false"
      title="Stop or restart this VM; its files are kept">${ICON.stop}Power ${caret}</button>
    <div class="menu" role="menu">
      <button type="button" role="menuitem" class="tone-danger" data-stop="${d.id}" data-name="${escapeHtml(d.name)}">${ICON.stop}Stop <span class="menu-sub">files are kept</span></button>
      <button type="button" role="menuitem" class="tone-restore" data-restart="${d.id}" data-name="${escapeHtml(d.name)}">${ICON.start}Restart <span class="menu-sub">stop, then boot</span></button>
    </div>
  </div>`;
  if (d.state === "stopped") return `<button class="tone-start" data-start="${d.id}" title="Boot the VM again; its files are as you left them">${ICON.start}Start</button>`;
  return "";
}

/** Rebuild and Destroy both replace or remove the VM, so they sit behind one
 *  button and each asks for confirmation. */
function manageControl(d) {
  const creating = d.state === "creating";
  return `<div class="menu-wrap">
    <button type="button" class="tone-change" data-menu-toggle aria-haspopup="menu" aria-expanded="false"
      title="Recreate or delete this VM">${ICON.rebuild}Manage ${caret}</button>
    <div class="menu" role="menu">
      <button type="button" role="menuitem" class="tone-restore" data-rebuild="${d.id}" data-name="${d.name}" data-empty="${d.empty ? 1 : 0}"
        ${creating ? `disabled title="A create or rebuild is already running — wait for it to finish"` : `title="${d.empty ? "Destroy the VM and start an empty one" : "Destroy the VM and recreate it from the original source"}"`}>${ICON.rebuild}Rebuild… <span class="menu-sub">${creating ? "already running" : "recreate the VM"}</span></button>
      <button type="button" role="menuitem" class="danger tone-danger" data-destroy="${d.id}" data-name="${d.name}">${ICON.destroy}Destroy… <span class="menu-sub">delete this project</span></button>
    </div>
  </div>`;
}

async function power(id, action) {
  powerBusy.set(id, action === "start" ? "Starting…" : action === "restart" ? "Restarting…" : "Stopping…");
  const repaint = () => {
    refreshNavTree();
    if (location.hash === `#project/${id}`) { if (lastDetail?.id === id) paintDetail(lastDetail); return renderDetail(id); }
    return refreshProjects();
  };
  if (lastDetail?.id === id && location.hash === `#project/${id}`) paintDetail(lastDetail); else refreshProjects();
  try {
    const r = await api(`/api/projects/${id}/${action}`, { method: "POST", body: {} });
    if (lastDetail?.id === id) lastDetail.state = r.state;
  } finally {
    powerBusy.delete(id);
    await repaint();
  }
}

// Change how much memory a project's VM has. A running VM restarts to take it.
async function changeMemory(id, name, currentMB, running) {
  const nowGB = currentMB ? +(currentMB / 1024).toFixed(2) : null;
  const answer = await sadboxPrompt(
    `Memory for "${name}", in GB${nowGB ? ` (now ${nowGB})` : ""}.\n\n` +
    (running
      ? "The VM restarts to apply it: agents and terminals running in it end. Its files, installed packages and logins are kept."
      : "It applies the next time the VM starts."),
    { title: "Change VM memory", inputLabel: "Memory (GB)", defaultValue: String(nowGB && nowGB >= 4 ? nowGB : 4), required: true, placeholder: "4" });
  if (answer == null) return;
  const gb = Number(answer.trim().replace(/\s*gb?$/i, ""));
  if (!Number.isFinite(gb) || gb <= 0) throw new Error("Enter a number of GB, for example 4");
  const memoryMB = Math.round(gb * 1024);
  if (memoryMB === currentMB) return;
  if (running) {
    powerBusy.set(id, "Restarting…");
    if (lastDetail?.id === id) paintDetail(lastDetail);
  }
  try {
    const r = await api(`/api/projects/${id}/memory`, { method: "PUT", body: { memoryMB } });
    if (r.applied === false) await sadboxAlert("The setting is saved, but the VM still reports its old memory size. A Rebuild will apply it.", { title: "Memory not applied" });
  } finally {
    powerBusy.delete(id);
    if (location.hash === `#project/${id}`) await renderDetail(id);
  }
}

// Change how many vCPUs a project's VM has. A running VM restarts to take it.
async function changeCpus(id, name, currentCpus, running) {
  const answer = await sadboxPrompt(
    `CPUs for "${name}"${currentCpus ? ` (now ${currentCpus})` : ""}.\n\n` +
    (running
      ? "The VM restarts to apply it: agents and terminals running in it end. Its files, installed packages and logins are kept."
      : "It applies the next time the VM starts."),
    { title: "Change VM CPUs", inputLabel: "CPUs", defaultValue: String(currentCpus && currentCpus >= 2 ? currentCpus : 4), required: true, placeholder: "4" });
  if (answer == null) return;
  const cpus = Number(answer.trim().replace(/\s*(vcpus?|cpus?)$/i, ""));
  if (!Number.isInteger(cpus) || cpus < 1 || cpus > 16) throw new Error("Enter a whole number of CPUs, 1–16");
  if (cpus === currentCpus) return;
  if (running) {
    powerBusy.set(id, "Restarting…");
    if (lastDetail?.id === id) paintDetail(lastDetail);
  }
  try {
    const r = await api(`/api/projects/${id}/cpus`, { method: "PUT", body: { cpus } });
    if (r.applied === false) await sadboxAlert("The setting is saved, but the VM still reports its old CPU count. A Rebuild will apply it.", { title: "CPUs not applied" });
  } finally {
    powerBusy.delete(id);
    if (location.hash === `#project/${id}`) await renderDetail(id);
  }
}

/** Install, update or remove an optional app, keeping the panel's spinner up
 *  for the (sometimes minutes-long) apt run. */
async function changeApp(id, appId, action, label) {
  appBusy.set(id, { app: appId, action });
  if (lastDetail?.id === id) paintDetail(lastDetail);
  try {
    const base = `/api/projects/${id}/apps`;
    let r;
    if (action === "install") {
      r = await api(base, { method: "POST", body: { id: appId } });
    } else if (action === "update") {
      r = await api(`${base}/${encodeURIComponent(appId)}/update`, { method: "POST", body: {} });
      if (r.updated === false) await sadboxAlert(`${label} is already up to date${r.version ? ` (${r.version})` : ""}.`, { title: "Already up to date" });
    } else {
      r = await api(`${base}/${encodeURIComponent(appId)}`, { method: "DELETE" });
    }
  } catch (err) {
    await sadboxAlert(`${label}: ${err.message}`, { title: `${label} failed` });
  } finally {
    appBusy.delete(id);
    if (location.hash === `#project/${id}`) await renderDetail(id);
  }
}

document.addEventListener("click", async (e) => {
  // grouped actions: the trigger opens the menu; any item (or a click
  // elsewhere) closes it before the action runs
  const toggle = e.target.closest("[data-menu-toggle]");
  if (toggle) {
    const wrap = toggle.closest(".menu-wrap");
    const open = !wrap.classList.contains("open");
    document.querySelectorAll(".menu-wrap.open").forEach((w) => { if (w !== wrap) w.classList.remove("open"); });
    wrap.classList.toggle("open", open);
    toggle.setAttribute("aria-expanded", String(open));
    return;
  }
  const menu = e.target.closest(".menu-wrap");
  document.querySelectorAll(".menu-wrap.open").forEach((w) => {
    if (w !== menu) { w.classList.remove("open"); }
    else if (e.target.closest(".menu")) {
      w.classList.remove("open");
      w.querySelector("[data-menu-toggle]")?.setAttribute("aria-expanded", "false");
    }
  });

  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.settingsTab) { showSettingsTab(b.dataset.settingsTab); return; }
  if (b.dataset.projectSort) { paintProjectSort(b.dataset.projectSort); return; }
  try {
    if (b.dataset.details) {
      location.hash = `project/${b.dataset.details}`;
    } else if (b.dataset.start) {
      await power(b.dataset.start, "start");
    } else if (b.dataset.stop) {
      if (await sadboxConfirm(`Stop "${b.dataset.name}"? Its files are kept, but whatever is running in it — agents, terminals, dev servers — ends.`, {
        title: "Stop VM", confirmText: "Stop", danger: true,
      })) {
        await power(b.dataset.stop, "stop");
      }
    } else if (b.dataset.restart) {
      if (await sadboxConfirm(`Restart "${b.dataset.name}"? The VM shuts down and boots again: its files, installed packages and logins are kept, but whatever is running in it — agents, terminals, dev servers — ends.`, {
        title: "Restart VM", confirmText: "Restart", danger: true,
      })) {
        await power(b.dataset.restart, "restart");
      }
    } else if (b.dataset.sync) {
      const force = b.dataset.force === "1";
      if (force && !(await sadboxConfirm("Overwrite the folder's versions of these files with the VM's? Your changes to them in the folder are lost.", {
        title: "Overwrite local files", confirmText: "Overwrite", danger: true,
      }))) return;
      const label = b.innerHTML;
      const container = b.closest(".card") || $("#view-detail");
      b.disabled = true; b.innerHTML = `<span class="spinner"></span> Syncing…`;
      try { await runSync(b.dataset.sync, container, force); }
      finally { b.disabled = false; b.innerHTML = label; }
    } else if (b.dataset.push) {
      const force = b.dataset.force === "1";
      if (force && !(await sadboxConfirm("Overwrite the VM's versions of these files with the folder's? The uncommitted changes to them in the VM are lost.", {
        title: "Overwrite VM files", confirmText: "Overwrite", danger: true,
      }))) return;
      const label = b.innerHTML;
      const container = b.closest(".card") || $("#view-detail");
      b.disabled = true; b.innerHTML = `<span class="spinner"></span> Pushing…`;
      try { await runPush(b.dataset.push, container, force); }
      finally { b.disabled = false; b.innerHTML = label; }
    } else if (b.dataset.linkFolder) {
      // connect a local folder to a project cloned from a git URL (reuses the folder picker)
      const id = b.dataset.linkFolder;
      pickerOnSelect = (path) => { setSyncFolder(id, path); };
      picker.showModal();
      loadDir(b.dataset.current || null).catch(() => loadDir(null));
    } else if (b.dataset.gitRemote) {
      openGitRemote(b.dataset);
    } else if (b.dataset.gitInit) {
      // an empty project's workdir: git init, nothing committed
      const id = b.dataset.gitInit;
      const label = b.innerHTML;
      b.disabled = true; b.innerHTML = `<span class="spinner"></span> Making it a repository…`;
      try {
        const r = await api(`/api/projects/${id}/git-init`, { method: "POST" });
        // the probe is being re-read: show what just happened until it lands
        if (lastDetail?.id === id) {
          lastDetail.git = { ...lastDetail.git, repo: true };
          if (r.branch) lastDetail.branch = r.branch;
          paintDetail(lastDetail);
        }
        if (location.hash === `#project/${id}`) await renderDetail(id);
      } finally { b.disabled = false; b.innerHTML = label; }
    } else if (b.dataset.checkpointNew) {
      await createCheckpointUi(b.dataset.checkpointNew, b.dataset.name || "project");
    } else if (b.dataset.checkpointLabel) {
      await editCheckpointLabel(b.dataset.project, b.dataset.checkpointLabel, b.dataset.title || "");
    } else if (b.dataset.checkpointPin) {
      await setCheckpointPinned(b.dataset.project, b.dataset.checkpointPin, b.dataset.pinned !== "1");
    } else if (b.dataset.checkpointRestore) {
      await restoreCheckpointUi(b.dataset.project, b.dataset.checkpointRestore, b.dataset.title || "checkpoint");
    } else if (b.dataset.checkpointDelete) {
      await deleteCheckpointUi(b.dataset.project, b.dataset.checkpointDelete, b.dataset.title || "checkpoint");
    } else if (b.dataset.unlinkFolder) {
      if (await sadboxConfirm("Disconnect this folder? Nothing in it is changed; the project just stops syncing there.", {
        title: "Disconnect folder", confirmText: "Disconnect",
      })) {
        setSyncFolder(b.dataset.unlinkFolder, null);
      }
    } else if (b.dataset.secrets) {
      const name = b.dataset.name
        || (lastDetail?.id === b.dataset.secrets ? lastDetail.name : null)
        || b.closest(".card")?.querySelector("h3").textContent.trim() || "project";
      openProjectSecrets(b.dataset.secrets, name);
    } else if (b.dataset.notifyOpen) {
      const name = b.dataset.notifyName || (lastDetail?.id === b.dataset.notifyOpen ? lastDetail.name : "project");
      await openNotificationSettings(b.dataset.notifyOpen, name);
    } else if (b.dataset.memory) {
      await changeMemory(b.dataset.memory, b.dataset.name, Number(b.dataset.mb) || null, b.dataset.running === "1");
    } else if (b.dataset.cpus) {
      await changeCpus(b.dataset.cpus, b.dataset.name, Number(b.dataset.cpuCount) || null, b.dataset.running === "1");
    } else if (b.dataset.installApp) {
      await changeApp(b.dataset.installApp, b.dataset.app, "install", b.dataset.label || b.dataset.app);
    } else if (b.dataset.updateApp) {
      await changeApp(b.dataset.updateApp, b.dataset.app, "update", b.dataset.label || b.dataset.app);
    } else if (b.dataset.removeApp) {
      if (await sadboxConfirm(`Remove ${b.dataset.label} from this VM? Its disk keeps any dependencies apt left for other packages; you can install it again here.`, {
        title: "Remove optional app", confirmText: "Remove", danger: true,
      })) {
        await changeApp(b.dataset.removeApp, b.dataset.app, "remove", b.dataset.label || b.dataset.app);
      }
    } else if (b.dataset.refreshTools) {
      const id = b.dataset.refreshTools;
      const label = b.innerHTML;
      b.disabled = true;
      b.innerHTML = `<span class="spinner"></span> Refreshing…`;
      try {
        await Promise.all([loadLatestTools(true), renderDetail(id, { refresh: true })]);
      } catch (err) {
        await sadboxAlert(err.message);
      } finally {
        b.disabled = false;
        b.innerHTML = label;
      }
    } else if (b.dataset.updateAll) {
      await updateAllTools(b.dataset.updateAll);
    } else if (b.dataset.updateTool) {
      await updateToolFromUi(b.dataset.updateTool, b.dataset.project);
    } else if (b.dataset.rebuild) {
      const what = b.dataset.empty === "1"
        ? `The VM is destroyed and an empty one takes its place: the repositories cloned in it go too.`
        : `The VM is destroyed and recreated from the project's original source (local folder re-copied, or git remote re-cloned); unsynced work inside it does not come back.`;
      if (await sadboxConfirm(`Rebuild "${b.dataset.name}"? ${what} The VM's workdir is copied to this machine first, and the agents' conversation history is kept.`, {
        title: "Rebuild VM", confirmText: "Rebuild", danger: true,
      })) {
        b.disabled = true; b.textContent = "Rebuilding…";
        try {
          await rebuildWithBackup(b.dataset.rebuild, false);
          refreshNavTree();
          if (location.hash.startsWith("#project/")) renderDetail(b.dataset.rebuild);
          else refreshProjects();
        } finally { b.disabled = false; b.textContent = "Rebuild"; }
      }
    } else if (b.dataset.destroy) {
      const id = b.dataset.destroy;
      if (destroying.has(id)) return;
      if (await sadboxConfirm(`Destroy project "${b.dataset.name}"? The VM and any work in it are deleted after a copy of its workdir is saved on this machine. The agents' conversation history is kept with this project; a new project with the same name gets a fresh one.`, {
        title: "Destroy project", confirmText: "Destroy", danger: true,
      })) {
        await destroyWithProgress(id, b.dataset.name || id);
      }
    }
  } catch (err) {
    await sadboxAlert(err.message);
    refreshProjects();
  }
});

// A rebuild copies the workdir to this machine first; when that copy cannot be
// made the supervisor refuses, and this is the only way past it.
async function rebuildWithBackup(id, force) {
  try {
    await api(`/api/projects/${id}/rebuild`, { method: "POST", body: { force } });
  } catch (err) {
    if (force || !/workdir to this machine/i.test(err.message)) throw err;
    if (!(await sadboxConfirm(`${err.message}\n\nRebuild anyway? Everything in the VM's workdir is lost.`, {
      title: "Rebuild without a backup?", confirmText: "Rebuild anyway", danger: true,
    }))) return;
    await rebuildWithBackup(id, true);
  }
}

// ---- checkpoint timeline actions ----
const CHECKPOINT_TRIGGERS = {
  manual: "Manual checkpoint",
  "before-rebuild": "Before rebuild",
  "before-destroy": "Before destroy",
  "before-restore": "Before restore",
  stop: "Before stop",
  periodic: "Automatic snapshot",
  legacy: "Earlier backup",
};
const checkpointTriggerLabel = (trigger) => CHECKPOINT_TRIGGERS[trigger] || "Checkpoint";

async function createCheckpointUi(id, name) {
  const answer = await sadboxPrompt(
    `Save a checkpoint of "${name}"'s workdir?\n\nA checkpoint is a copy of the files in the VM right now. Label it so it is easy to find later; leave it empty for an automatic name.`,
    { title: "Create checkpoint", inputLabel: "Label (optional)", placeholder: "Before theme changes" },
  );
  if (answer == null) return;
  const r = await api(`/api/projects/${id}/checkpoints`, {
    method: "POST", body: { label: answer.trim() || undefined },
  });
  if (!r.checkpoint) {
    await sadboxAlert("The workdir is empty — there is nothing to checkpoint.", { title: "Nothing to save" });
    return;
  }
  if (location.hash === `#project/${id}`) await renderDetail(id);
}

async function editCheckpointLabel(id, file, current) {
  const answer = await sadboxPrompt(
    "Give this checkpoint a name. Leave it empty to use the automatic trigger name.",
    { title: "Checkpoint label", inputLabel: "Label", defaultValue: current || "", placeholder: "Before theme changes" },
  );
  if (answer == null) return;
  await api(`/api/projects/${id}/checkpoints/${encodeURIComponent(file)}`, {
    method: "PATCH", body: { label: answer.trim() || null },
  });
  if (location.hash === `#project/${id}`) await renderDetail(id);
}

async function setCheckpointPinned(id, file, pinned) {
  await api(`/api/projects/${id}/checkpoints/${encodeURIComponent(file)}`, {
    method: "PATCH", body: { pinned },
  });
  if (location.hash === `#project/${id}`) await renderDetail(id);
}

async function restoreCheckpointUi(id, file, title) {
  if (!(await sadboxConfirm(
    `Restore checkpoint "${title}"?\n\nIts files are written over the VM's workdir; files it does not hold are left alone. A copy of what is there now is kept as a new checkpoint first, so this can be undone.`,
    { title: "Restore checkpoint", confirmText: "Restore", danger: true },
  ))) return;
  const r = await api(`/api/projects/${id}/checkpoints/${encodeURIComponent(file)}/restore`, {
    method: "POST", body: {},
  });
  if (location.hash === `#project/${id}`) await renderDetail(id);
  await sadboxAlert(
    `Restored ${r.entries} entr${r.entries === 1 ? "y" : "ies"} from the checkpoint.${r.kept ? " The work that was there is kept as a new checkpoint." : ""}`,
    { title: "Checkpoint restored" },
  );
}

async function deleteCheckpointUi(id, file, title) {
  if (!(await sadboxConfirm(
    `Delete checkpoint "${title}"?\n\nThis removes the saved copy from this machine. It cannot be undone.`,
    { title: "Delete checkpoint", confirmText: "Delete", danger: true },
  ))) return;
  await api(`/api/projects/${id}/checkpoints/${encodeURIComponent(file)}`, { method: "DELETE" });
  if (location.hash === `#project/${id}`) await renderDetail(id);
}

// ---- a project's vault dialog: which items it may use ----
const psec = $("#psec");
let psecProjectId = null;

// what this VM holds for a proxy item — not the value, but token-shaped, so it
// stays masked until the eye is clicked
function placeholderLine(s) {
  if (s.mode !== "proxy") return "";
  if (!s.placeholder) return `<div class="phline hint">placeholder made when the VM next gets its vault items</div>`;
  const shown = revealedPlaceholders.has(s.id);
  return `<div class="phline"><span class="hint">in this VM (placeholder):</span>
    <code class="vval${shown ? "" : " masked"}">${shown ? escapeHtml(s.placeholder) : MASK}</code>
    <button type="button" class="mini eye" data-ph-reveal="${s.id}" title="${shown ? "Hide" : "Show the placeholder"}">${shown ? "🙈" : "👁"}</button>
    <button type="button" class="link-add" data-copy="${escapeHtml(s.placeholder)}">copy</button></div>`;
}

async function renderProjectVault() {
  const [view] = await Promise.all([api(`/api/projects/${psecProjectId}/vault`), refreshVault()]);
  const mine = new Map(view.map((s) => [s.id, s]));
  $("#psec-items").innerHTML = vaultCache.length
    ? vaultCache.map((s) => {
        const m = mine.get(s.id);
        return `<div class="psec-g"><label><input type="checkbox" name="psec-g" value="${s.id}" ${m ? "checked" : ""}>
          <span class="sec-name">${escapeHtml(s.name)}</span></label> ${kindBadge(s)}${modeBadges(s)}
          <div class="vrow vvalue">${valueCell(s)}</div>${m ? placeholderLine(m) : ""}</div>`;
      }).join("")
    : `<span class="empty">the vault is empty</span>`;
  $("#psec-status").textContent = "";
}

async function openProjectSecrets(id, name) {
  psecProjectId = id;
  $("#psec-title").textContent = `Vault — ${name}`;
  psec.showModal();
  await renderProjectVault();
}

$("#psec-close").onclick = () => psec.close();
$("#psec-new").onclick = () => openItemDialog(null, { projectIds: [psecProjectId], after: renderProjectVault });
psec.addEventListener("click", async (e) => {
  const eye = e.target.closest("[data-reveal]");
  if (eye) {
    const id = eye.dataset.reveal;
    try {
      if (revealed.has(id)) revealed.delete(id);
      else {
        revealed.set(id, (await api(`/api/vault/${id}/value`)).value);
        setTimeout(() => { revealed.delete(id); if (psec.open) renderProjectVault(); }, 30_000);
      }
      await renderProjectVault();
    } catch (err) { await sadboxAlert(err.message); }
    return;
  }
  const ph = e.target.closest("[data-ph-reveal]");
  if (ph) {
    const id = ph.dataset.phReveal;
    if (revealedPlaceholders.has(id)) revealedPlaceholders.delete(id);
    else {
      revealedPlaceholders.set(id, true);
      setTimeout(() => { revealedPlaceholders.delete(id); if (psec.open) renderProjectVault(); }, 30_000);
    }
    await renderProjectVault();
    return;
  }
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "copied"; }
  catch { b.textContent = "copy failed"; }
  setTimeout(() => { b.textContent = "copy"; }, 1500);
});
$("#psec-apply").onclick = async () => {
  const ids = [...psec.querySelectorAll("input[name=psec-g]:checked")].map((c) => c.value);
  try {
    await api(`/api/projects/${psecProjectId}/vault`, { method: "PUT", body: { itemIds: ids } });
    await renderProjectVault(); // newly given proxy items now have their placeholders
    $("#psec-status").textContent = "saved — the VM has its items";
  } catch (err) { $("#psec-status").textContent = err.message; }
};

// ---- git remote of an existing project (origin in the VM's workdir) ----
const gitremote = $("#gitremote");
let gitremoteFor = null;
function openGitRemote({ gitRemote: id, name, current, token, cloned, credentials }) {
  gitremoteFor = id;
  const f = $("#gitremote-form");
  f.reset();
  f.remote.value = current;
  f.token.placeholder = token === "1" ? "leave blank to keep the current token" : "leave blank for none";
  $("#gitremote-title").textContent = `Git remote — ${name}`;
  $("#gitremote-hint").textContent = "Set as origin in the VM's workdir, so the agent can fetch and push."
    + " A token is kept in the vault; the VM only gets a placeholder."
    + (credentials === "1" && !current ? " This remote's URL has embedded credentials and is shown redacted; enter the full URL to replace it." : "")
    + (cloned === "1" && current ? " Rebuild re-clones from this URL." : "");
  $("#gitremote-status").textContent = "";
  gitremote.showModal();
}
$("#gitremote-close").onclick = () => gitremote.close();
$("#gitremote-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector("button[type=submit]");
  btn.disabled = true;
  $("#gitremote-status").textContent = "Saving…";
  try {
    await api(`/api/projects/${gitremoteFor}/git-remote`, {
      method: "PUT", body: { remote: f.remote.value.trim(), token: f.token.value || undefined },
    });
    gitremote.close();
    if (location.hash === `#project/${gitremoteFor}`) renderDetail(gitremoteFor);
  } catch (err) {
    $("#gitremote-status").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---- folder picker ----
const picker = $("#picker");
let pickerPath = null;
let pickerDisplayPath = null;
let pickerOnSelect = null; // what to do with the chosen folder (default: fill the create form)

async function loadDir(path) {
  const q = path ? `?path=${encodeURIComponent(path)}` : "";
  const d = await api(`/api/fs/dirs${q}`);
  pickerPath = d.path;
  pickerDisplayPath = d.displayPath || d.path;
  $("#picker-current").textContent = pickerDisplayPath;
  // a project's source may be a repository (history comes along) or a plain
  // folder (its files are copied in and committed in the VM)
  $("#picker-hint").textContent = d.isGitRepo ? "✓ git repository — its history comes along"
    : "plain folder — files will be copied in";
  $("#picker-hint").style.color = "var(--ok)";
  const items = [];
  if (d.parent) items.push(`<li data-dir="${d.parent}" class="up">↩ ..</li>`);
  // WSL: jump between the Linux home and the Windows drives
  for (const r of d.roots || []) {
    if (r.path === d.path) continue;
    items.push(`<li data-dir="${r.path}" class="root">🗂 ${r.label}</li>`);
  }
  items.push(...d.dirs.map((e) =>
    `<li data-dir="${d.path === "/" ? "" : d.path}/${e.name}">
       📁 ${e.name}${e.isGitRepo ? ` <span class="git-badge">git</span>` : ""}</li>`));
  $("#picker-list").innerHTML = items.join("") || `<li class="empty">no subfolders</li>`;
}

$("#btn-browse").onclick = () => {
  pickerOnSelect = null;
  picker.showModal();
  loadDir($("#create-form").sourcePath.value.trim() || null).catch(() => loadDir(null));
};
$("#picker-close").onclick = () => picker.close();
$("#picker-home").onclick = () => loadDir(null);
$("#picker-list").onclick = (e) => {
  const li = e.target.closest("li[data-dir]");
  if (li) loadDir(li.dataset.dir).catch((err) => sadboxAlert(err.message));
};
$("#picker-select").onclick = () => {
  const done = pickerOnSelect; pickerOnSelect = null;
  if (pickerPath) {
    // the form shows the friendly Windows path; the API turns it into /mnt/<drive>
    if (done) done(pickerPath); else $("#create-form").sourcePath.value = pickerDisplayPath || pickerPath;
  }
  picker.close();
};

// ---- create project ---- (form replaces the grid while open)
// name + version chips for a baked-in toolchain (create form + detail view)
function toolchainHtml(tools) {
  if (!tools || !tools.length) return `<span class="hint">—</span>`;
  return tools.map((t) => t.version
    ? `<span class="tool"><b>${escapeHtml(t.label)}</b> <span class="tv">${escapeHtml(t.version)}</span></span>`
    : `<span class="tool absent" title="not installed in this VM">${escapeHtml(t.label)} <span class="tv">absent</span></span>`
  ).join("");
}

async function loadCreateToolchain() {
  const el = $("#create-toolchain");
  if (!el) return;
  if (baseToolchain) el.innerHTML = toolchainHtml(baseToolchain.tools);
  try {
    el.innerHTML = toolchainHtml((await loadBaseToolchain()).tools);
  } catch (e) {
    if (!baseToolchain) el.innerHTML = `<span class="hint">couldn't detect (${escapeHtml(e.message)})</span>`;
  }
}

// The toolchain baked into the base image. Shared by the create form and by a
// project's "Base image" panel when its VM is stopped (or its probe has not
// answered yet), so a stopped project still shows versions instead of nothing.
// Kept for a minute: a rebuilt image is picked up on the next open/render,
// while the supervisor itself re-reads the image's recipe label.
const BASE_TOOLCHAIN_TTL_MS = 60_000;
let baseToolchain = null;
let baseToolchainAt = 0;
let baseToolchainError = null;
let baseToolchainBusy = null;

function baseToolchainFresh() {
  return baseToolchainAt > 0 && Date.now() - baseToolchainAt < BASE_TOOLCHAIN_TTL_MS;
}

function loadBaseToolchain(force = false) {
  if (!force && baseToolchainFresh()) {
    return baseToolchain ? Promise.resolve(baseToolchain) : Promise.reject(new Error(baseToolchainError || "could not read the base image"));
  }
  if (baseToolchainBusy) return baseToolchainBusy;
  baseToolchainBusy = api(`/api/toolchain${force ? "?refresh=1" : ""}`)
    .then((data) => { baseToolchain = data; baseToolchainError = null; return data; })
    .catch((e) => { baseToolchainError = e.message; throw e; })
    .finally(() => { baseToolchainAt = Date.now(); baseToolchainBusy = null; });
  return baseToolchainBusy;
}

/** Fetch the base-image toolchain in the background and repaint the detail
 *  panel when it lands (a stopped VM has no probe of its own). */
function warmBaseToolchain() {
  if (baseToolchainFresh() || baseToolchainBusy) return;
  const repaint = () => {
    if (lastDetail && location.hash === `#project/${lastDetail.id}`) paintDetail(lastDetail);
  };
  loadBaseToolchain().then(repaint).catch(repaint);
}

// Optional apps a new VM can be given now (the same list is on the project
// page afterwards). The catalog lives in the supervisor (core/apps.ts).
let appCatalogCache = null;
async function loadCreateApps() {
  const el = $("#create-apps");
  if (!el) return;
  try {
    appCatalogCache ??= (await api("/api/apps")).apps;
    el.innerHTML = appCatalogCache.length ? appCatalogCache.map((a) => `
      <div class="app-choice">
        <input type="checkbox" id="create-app-${escapeHtml(a.id)}" name="optionalApp" value="${escapeHtml(a.id)}">
        <label for="create-app-${escapeHtml(a.id)}"><b>${escapeHtml(a.label)}</b>${appSize(a)}
          <span class="app-short">${escapeHtml(a.summary || "")}</span></label>
        ${appInfo(a)}
      </div>`).join("") : `<span class="hint">none available</span>`;
  } catch (e) {
    el.innerHTML = `<span class="hint">couldn't load (${escapeHtml(e.message)})</span>`;
  }
}
const appSize = (a) => a.approxMB ? ` <span class="hint">· about ${a.approxMB >= 1024 ? (a.approxMB / 1024).toFixed(1) + " GB" : a.approxMB + " MB"}</span>` : "";
const appInfo = (a) => a.description
  ? `<button type="button" class="app-info" aria-label="About ${escapeHtml(a.label)}" data-tip="${escapeHtml(a.description)}" data-tip-click>i</button>`
  : "";

// show the folder fields or the git-clone fields based on the source-mode toggle;
// only the visible source input is `required` (a required hidden field blocks submit)
function syncSrcMode() {
  const form = $("#create-form");
  if (!form) return;
  const mode = (form.querySelector("input[name=srcMode]:checked") || {}).value || "local";
  form.querySelectorAll(".src-group").forEach((g) => { g.hidden = g.dataset.src !== mode; });
  form.sourcePath.required = mode === "local";
  form.cloneRemote.required = mode === "git";
}

// ---- create progress: the form turns into a live view of the supervisor's
// event log while the project is being made (POST /api/projects is long) ----
let createBusy = false;
let createWatch = null;
const CREATE_PHASES = {
  image: "Preparing the VM image",
  "create.start": "Creating the project",
  "vm.ready": "VM booted",
  "proxy.configure": "Connecting the egress proxy",
  "vault.inject": "Preparing vault access",
  "workdir.ready": "Files are in place",
  "agent.update": "Updating the agents",
  "app.install": "Installing packages",
  "app.installed": "App installed",
  "app.install.error": "App install failed",
  "app.service": "Starting an app service",
  "app.service.error": "App service failed",
  "app.update": "Updating an app",
  "app.updated": "App updated",
  "terminal.ready": "Starting the terminal",
  "create.done": "Done",
};
const normProjectName = (s) => String(s).toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
const elapsedText = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const eventTime = (at) => {
  const d = new Date(String(at).includes("T") ? at : String(at).replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? "" : d.toTimeString().slice(0, 8);
};

const cpRaw = $("#cp-raw");
$("#cp-copy-logs").onclick = async () => {
  const b = $("#cp-copy-logs");
  try { await navigator.clipboard.writeText(cpRaw.textContent); b.textContent = "copied"; }
  catch { b.textContent = "copy failed"; }
  setTimeout(() => { b.textContent = "copy logs"; }, 1500);
};

function resetCreateProgress() {
  createBusy = false;
  createWatch?.stop();
  createWatch = null;
  const form = $("#create-form");
  form.classList.remove("busy");
  form.removeAttribute("aria-busy");
  $("#create-progress").hidden = true;
  $("#cp-log").innerHTML = "";
  cpRaw.textContent = "";
  $("#cp-phase").textContent = "Starting…";
  $("#cp-elapsed").textContent = "0:00";
  $("#cp-error").hidden = true;
  $("#cp-error").textContent = "";
  $("#cp-actions").hidden = true;
  const btn = $("#btn-create");
  btn.disabled = false;
  btn.textContent = "Create";
}

function startCreateProgress(name, mode, startedAt) {
  createBusy = true;
  const form = $("#create-form");
  form.classList.add("busy");
  form.setAttribute("aria-busy", "true");
  $("#create-progress").hidden = false;
  $("#cp-title").textContent = `Creating ${name}`;
  $("#cp-phase").textContent = mode === "git"
    ? "Preparing the image and cloning the repository…"
    : "Preparing the image and booting the VM…";
  $("#cp-elapsed").textContent = "0:00";
  $("#cp-log").innerHTML = "";
  cpRaw.textContent = "";
  $("#cp-error").hidden = true;
  $("#cp-error").textContent = "";
  $("#cp-actions").hidden = true;
  const btn = $("#btn-create");
  btn.disabled = true;
  btn.textContent = "Creating…";

  let stopped = false, timer = null, lastId = 0, id = null;
  // raw output arrives line by line; collect it and write in batches, so a
  // verbose create does not re-lay-out the pane for every line (S-05)
  const rawLines = [];
  let rawTimer = null, stepCount = 0;
  const flushRaw = () => {
    if (rawTimer) { clearTimeout(rawTimer); rawTimer = null; }
    if (!rawLines.length) return;
    cpRaw.textContent += (cpRaw.textContent ? "\n" : "") + rawLines.join("\n");
    rawLines.length = 0;
    if (cpRaw.textContent.length > 200_000) cpRaw.textContent = cpRaw.textContent.slice(-150_000);
    cpRaw.scrollTop = cpRaw.scrollHeight;
  };
  const tick = setInterval(() => { $("#cp-elapsed").textContent = elapsedText(Date.now() - startedAt); }, 500);
  const phase = (text) => { $("#cp-phase").textContent = text; };
  const addLog = (ev) => {
    const source = ev.type.slice(4) || "log";
    rawLines.push(`${eventTime(ev.at)} [${source}] ${ev.detail}`);
    if (rawLines.length >= 50) flushRaw();
    else if (!rawTimer) rawTimer = setTimeout(flushRaw, 250);
  };
  const addEvent = (ev) => {
    // raw command output goes to its own tab; the step list stays readable
    if (ev.type.startsWith("log.")) { addLog(ev); return; }
    const li = document.createElement("li");
    const t = document.createElement("span");
    t.className = "t";
    t.textContent = eventTime(ev.at);
    const d = document.createElement("span");
    d.className = "ev";
    const label = CREATE_PHASES[ev.type] || ev.type;
    d.innerHTML = `<strong>${escapeHtml(label)}</strong>` + (ev.detail ? ` <span class="hint">${escapeHtml(ev.detail)}</span>` : "");
    li.append(t, d);
    if (++stepCount > 300) $("#cp-log").firstElementChild?.remove(); // bounded
    $("#cp-log").append(li);
    $("#cp-log").scrollTop = $("#cp-log").scrollHeight;
    phase(label);
  };
  const read = async () => {
    if (!id) {
      // the row appears as soon as the supervisor starts provisioning
      const list = await api("/api/projects");
      const found = list.find((x) => normProjectName(x.name) === name && x.state === "creating")
        || list.find((x) => normProjectName(x.name) === name);
      if (!found) return 0;
      id = found.id;
      phase("Booting the VM…");
    }
    const events = await api(`/api/projects/${encodeURIComponent(id)}/events?after=${lastId}`);
    for (const ev of events) { lastId = ev.id; addEvent(ev); }
    return events.length;
  };
  const poll = async () => {
    if (stopped) return;
    try { await read(); } catch {}
    if (!stopped) timer = setTimeout(poll, id ? 700 : 600);
  };
  const drain = async () => {
    for (let i = 0; i < 20 && !stopped; i++) {
      let n = 0;
      try { n = await read(); } catch { break; }
      if (n < 100) break;
    }
  };
  poll();
  createWatch = {
    stop() { stopped = true; clearInterval(tick); clearTimeout(timer); flushRaw(); },
    phase,
    drain,
  };
}

function openCreateForm() {
  if (createBusy) return; // one create at a time
  resetCreateProgress();
  $("#create-form").hidden = false;
  $("#projects").hidden = true;
  $("#btn-new").hidden = true;
  loadCreateToolchain();
  loadCreateApps();
  syncSrcMode();
  // fresh items and labels, including ones made on the Vaults page or here
  refreshVault().catch(() => {});
}
function closeCreateForm() {
  if (createBusy) return;
  $("#create-form").hidden = true;
  $("#projects").hidden = false;
  $("#btn-new").hidden = false;
}
$("#btn-new").onclick = openCreateForm;
$("#home-new").onclick = () => { openCreateNext = true; location.hash = "projects"; };
$("#btn-cancel").onclick = closeCreateForm;
$("#cp-back").onclick = resetCreateProgress;

// ---- destroy progress: a blocking dialog while the VM and its data go ----
const destroying = new Set();
const DESTROY_PHASES = {
  "destroy.start": "Removing the VM and its data",
  "history.copyout": "Saving agent history",
  "history.copyout.error": "Agent history could not be saved",
  "destroy.vm": "VM removed",
  "vault.purge": "Removing vault access",
  "destroy.cleanup": "Removing rules, forwards and files",
  "destroy": "Destroyed",
  "destroy.error": "Could not destroy the project",
};
const dp = $("#destroy-progress");
const dpTitle = $("#dp-title");
const dpPhase = $("#dp-phase");
const dpElapsed = $("#dp-elapsed");
const dpLog = $("#dp-log");
const dpError = $("#dp-error");
const dpActions = $("#dp-actions");
const dpClose = $("#dp-close");
const dpBack = $("#dp-back");

dpClose.onclick = () => dp.close();
dpBack.onclick = () => dp.close();
dp.addEventListener("cancel", (e) => { if (dp.dataset.busy === "1") e.preventDefault(); });

/** Destroy with a visible, blocking progress dialog. The supervisor's events
 *  drive the steps; the buttons are disabled so a second click cannot start
 *  another destroy. */
async function destroyWithProgress(id, name) {
  if (destroying.has(id)) return;
  destroying.add(id);
  const buttons = [...document.querySelectorAll(`[data-destroy="${id}"]`)]
    .map((b) => ({ b, html: b.innerHTML }));
  for (const { b } of buttons) {
    b.disabled = true;
    b.innerHTML = `<span class="spinner"></span>Destroying…`;
  }

  dp.dataset.busy = "1";
  dpTitle.textContent = `Destroying ${name}`;
  dpPhase.textContent = "Starting…";
  dpElapsed.textContent = "0:00";
  dpLog.innerHTML = "";
  dpError.hidden = true;
  dpError.textContent = "";
  dpActions.hidden = true;
  dpClose.hidden = true;
  if (!dp.open) dp.showModal();

  const startedAt = Date.now();
  const tick = setInterval(() => { dpElapsed.textContent = elapsedText(Date.now() - startedAt); }, 500);
  let stopped = false, timer = null, lastId = 0;
  const addEvent = (ev) => {
    const label = DESTROY_PHASES[ev.type] || ev.type;
    const li = document.createElement("li");
    const t = document.createElement("span");
    t.className = "t";
    t.textContent = eventTime(ev.at);
    const d = document.createElement("span");
    d.className = "ev";
    d.innerHTML = `<strong>${escapeHtml(label)}</strong>` + (ev.detail ? ` <span class="hint">${escapeHtml(ev.detail)}</span>` : "");
    li.append(t, d);
    dpLog.append(li);
    dpLog.scrollTop = dpLog.scrollHeight;
    dpPhase.textContent = label;
  };
  const poll = async () => {
    if (stopped) return;
    try {
      const events = await api(`/api/projects/${encodeURIComponent(id)}/events?after=${lastId}`);
      for (const ev of events) { lastId = ev.id; addEvent(ev); }
    } catch {}
    if (!stopped) timer = setTimeout(poll, 600);
  };
  // Start from the events already there; the destroy's own start is the next one.
  try {
    const tail = await api(`/api/projects/${encodeURIComponent(id)}/events?tail=1&limit=1`);
    lastId = tail.length ? tail[tail.length - 1].id : 0;
  } catch {}
  poll();

  try {
    const url = `/api/projects/${encodeURIComponent(id)}`;
    try {
      await api(url, { method: "DELETE" });
    } catch (err) {
      // the supervisor copies the workdir out first and refuses when it cannot;
      // this is the only way past that, and it is a deliberate second answer
      if (!/workdir to this machine/i.test(err.message)) throw err;
      if (!(await sadboxConfirm(`${err.message}\n\nDestroy it anyway? Everything in the VM's workdir is lost.`, {
        title: "Destroy without a backup?", confirmText: "Destroy anyway", danger: true,
      }))) throw err;
      await api(`${url}?force=1`, { method: "DELETE" });
    }
    stopped = true;
    clearInterval(tick);
    clearTimeout(timer);
    try {
      const events = await api(`/api/projects/${encodeURIComponent(id)}/events?after=${lastId}`);
      for (const ev of events) { lastId = ev.id; addEvent(ev); }
    } catch {}
    dpPhase.textContent = "Destroyed";
    dp.dataset.busy = "0";
    destroying.delete(id);
    setTimeout(() => { if (dp.open) dp.close(); }, 350);
    if (location.hash === `#project/${id}`) location.hash = "projects";
    refreshProjects();
    refreshNavTree();
  } catch (err) {
    stopped = true;
    clearInterval(tick);
    clearTimeout(timer);
    dpPhase.textContent = "Could not destroy the project";
    dpError.textContent = err.message;
    dpError.hidden = false;
    dpActions.hidden = false;
    dpClose.hidden = false;
    dp.dataset.busy = "0";
    destroying.delete(id);
    for (const { b, html } of buttons) { b.disabled = false; b.innerHTML = html; }
    refreshProjects();
  }
}
// make a vault item without leaving the create form; it shows up (and can be
// ticked) as soon as the dialog saves, whether or not any project is chosen
$("#create-vault-new").onclick = () => openItemDialog(null, { after: refreshVault });
$("#git-toggle").onchange = (e) => { $("#git-fields").hidden = !e.target.checked; };
$("#src-mode").addEventListener("change", syncSrcMode);

// ---- settings ----
let settingsFlags = [];

/** Show one Settings card and mark its tab. The cards stay in the page, so
 *  their forms keep what is typed when another tab is opened. */
function showSettingsTab(key) {
  const view = $("#view-settings");
  if (!view) return;
  const tabs = [...view.querySelectorAll("[data-settings-tab]")];
  const chosen = tabs.some((b) => b.dataset.settingsTab === key) ? key : "defaults";
  for (const b of tabs) {
    const on = b.dataset.settingsTab === chosen;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  for (const p of view.querySelectorAll("[data-settings-panel]")) {
    p.hidden = p.dataset.settingsPanel !== chosen;
  }
}

$("#view-settings .settings-tabs")?.addEventListener("keydown", (e) => {
  const tabs = [...e.currentTarget.querySelectorAll("[data-settings-tab]")];
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  let next = -1;
  if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
  else if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = tabs.length - 1;
  else return;
  e.preventDefault();
  tabs[next].focus();
  showSettingsTab(tabs[next].dataset.settingsTab);
});

function renderFlags() {
  const el = $("#settings-flags");
  if (!el) return;
  el.innerHTML = settingsFlags.map((f) => {
    const source = f.source === "environment" ? `set by ${escapeHtml(f.env)}`
      : f.source === "setting" ? "saved" : "default";
    return `<label class="flag-row${f.editable ? "" : " locked"}">
      <input type="checkbox" data-flag="${escapeHtml(f.key)}"${f.value ? " checked" : ""}${f.editable ? "" : " disabled"}>
      <span class="flag-body">
        <b>${escapeHtml(f.label)}</b>
        <span class="hint">${escapeHtml(f.help)}</span>
        <span class="flag-src">${source}</span>
      </span>
    </label>`;
  }).join("");
}

function paintContextThreshold() {
  const range = $("#contextCompactPercent");
  const out = $("#contextCompactValue");
  if (range && out) out.textContent = `${range.value}%`;
}

const PROJECT_SORT_LABELS = { created: "Newest created", last_used: "Last used" };

function paintProjectSort(value) {
  const sort = value === "last_used" ? "last_used" : "created";
  const form = $("#settings-form");
  if (form?.projectSort) form.projectSort.value = sort;
  const label = $("#projectSortLabel");
  if (label) label.textContent = PROJECT_SORT_LABELS[sort];
  document.querySelectorAll("#projectSortOptions [data-project-sort]").forEach((b) =>
    b.setAttribute("aria-checked", String(b.dataset.projectSort === sort)));
}

$("#contextCompactPercent")?.addEventListener("input", paintContextThreshold);

async function loadSettings() {
  showSettingsTab("defaults");
  const s = await api("/api/settings");
  const f = $("#settings-form");
  f.defaultCpus.value = s.defaultCpus;
  f.defaultMemoryMB.value = s.defaultMemoryMB;
  f.defaultDiskGB.value = s.defaultDiskGB;
  paintProjectSort(s.projectSort);
  f.restoreWorkspace.checked = s.restoreWorkspace !== false;
  f.resumeAgents.checked = s.resumeAgents !== false;
  f.contextCompactPercent.value = s.contextCompactPercent;
  paintContextThreshold();
  const nf = $("#notifications-form");
  if (nf) {
    nf.notificationsEnabled.checked = s.notificationsEnabled !== false;
    nf.notificationSound.checked = s.notificationSound !== false;
  }
  settingsFlags = s.flags || [];
  renderFlags();
  basePins = { ...(s.baseTools || {}) };
  renderSettingsBaseTools();
  loadBaseToolVersions();
  $("#settings-status").textContent = "";
  $("#settings-flags-status").textContent = "";
  $("#settings-base-status").textContent = "";
  $("#notifications-status").textContent = "";
  paintNotificationPermissions();
  loadGlobalRules();
}

// ---- browser notification settings (app-wide + per project) ----
function notificationPermissionInfo() {
  const p = window.sadboxNotifications ? window.sadboxNotifications.permission() : "unsupported";
  if (p === "granted") return { state: "granted", text: "Browser permission: allowed", action: false };
  if (p === "denied") {
    return { state: "denied", text: "Browser permission: blocked — allow notifications for this site in your browser settings", action: false };
  }
  if (p === "unsupported") return { state: "unsupported", text: "This browser does not support notifications", action: false };
  return { state: "default", text: "Browser permission: not requested yet", action: true };
}
function notificationPermissionHtml() {
  const info = notificationPermissionInfo();
  return `<span class="notify-perm-text ${info.state}">${escapeHtml(info.text)}</span>
    ${info.action ? `<button type="button" class="mini" data-notify-allow>Allow notifications</button>` : ""}`;
}
function paintNotificationPermissions() {
  document.querySelectorAll("[data-notify-permission]").forEach((el) => {
    el.innerHTML = notificationPermissionHtml();
  });
}
document.addEventListener("click", async (e) => {
  if (!e.target.closest("[data-notify-allow]")) return;
  if (!window.sadboxNotifications) return;
  await window.sadboxNotifications.requestPermission();
  paintNotificationPermissions();
});

$("#notifications-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const st = $("#notifications-status");
  try {
    const s = await api("/api/settings", {
      method: "PUT",
      body: {
        notificationsEnabled: f.get("notificationsEnabled") === "on",
        notificationSound: f.get("notificationSound") === "on",
      },
    });
    const form = $("#notifications-form");
    form.notificationsEnabled.checked = s.notificationsEnabled !== false;
    form.notificationSound.checked = s.notificationSound !== false;
    if (window.sadboxNotifications) window.sadboxNotifications.configChanged();
    st.textContent = "saved";
    st.style.color = "var(--ok)";
    paintNotificationPermissions();
  } catch (err) {
    st.textContent = err.message;
    st.style.color = "var(--bad)";
  }
};
$("#notifications-test").onclick = async () => {
  const st = $("#notifications-status");
  const form = $("#notifications-form");
  try {
    await window.sadboxNotifications.testNotification({ sound: form.notificationSound.checked });
    st.textContent = "test notification sent";
    st.style.color = "var(--ok)";
    paintNotificationPermissions();
  } catch (err) {
    st.textContent = err.message;
    st.style.color = "var(--bad)";
    paintNotificationPermissions();
  }
};
$("#notifications-test-sound").onclick = () => {
  window.sadboxNotifications?.playChime();
};

// ---- per-project notification overrides (project detail modal) ----
const notifyDlg = $("#notifications-dialog");
let notifyProject = null; // { id, name, defaults, project }
let notifyDirty = false;

function notificationSelectOptions(field, current, defaults) {
  const inheritLabel = field === "enabled"
    ? `Use app setting (${defaults.enabled ? "on" : "off"})`
    : `Use app setting (${defaults.sound ? "sound on" : "muted"})`;
  const onLabel = field === "enabled" ? "On" : "Sound on";
  const offLabel = field === "enabled" ? "Off" : "Muted";
  const value = current === null ? "inherit" : current ? "on" : "off";
  const opt = (v, label) => `<option value="${v}"${value === v ? " selected" : ""}>${label}</option>`;
  return opt("inherit", inheritLabel) + opt("on", onLabel) + opt("off", offLabel);
}

function notifyDialogValue(field) {
  const v = $(`#notify-dialog-${field}`)?.value;
  return v === "inherit" ? null : v === "on";
}

function paintNotifyDialogEffective() {
  if (!notifyProject) return;
  const enabled = notifyDialogValue("enabled"), sound = notifyDialogValue("sound");
  const effEnabled = enabled === null ? notifyProject.defaults.enabled : enabled;
  const effSound = sound === null ? notifyProject.defaults.sound : sound;
  const overridden = enabled !== null || sound !== null;
  const note = $("#notify-dialog-effective");
  if (note) {
    note.innerHTML = `Currently: notifications ${effEnabled ? "on" : "off"} · sound ${effSound ? "on" : "muted"} ` +
      `<span>(${overridden ? "overridden for this project" : "from app settings"})</span>`;
  }
}

function renderNotifyDialog() {
  if (!notifyProject) return;
  notifyDirty = false;
  const { defaults, project } = notifyProject;
  $("#notify-dialog-enabled").innerHTML = notificationSelectOptions("enabled", project.overrides.enabled, defaults);
  $("#notify-dialog-sound").innerHTML = notificationSelectOptions("sound", project.overrides.sound, defaults);
  paintNotifyDialogEffective();
  $("#notify-dialog-loading").hidden = true;
  $("#notify-dialog-content").hidden = false;
  $("#notify-dialog-status").textContent = "";
  $("#notify-dialog-status").style.color = "";
  paintNotificationPermissions();
}

function setNotifyDialogBusy(busy) {
  $("#notify-dialog-save").disabled = busy;
  $("#notify-dialog-reset").disabled = busy;
}

async function openNotificationSettings(id, name) {
  if (!notifyDlg) return;
  notifyProject = null;
  notifyDirty = false;
  $("#notify-dialog-title").textContent = `Notifications — ${name}`;
  $("#notify-dialog-loading").textContent = "Loading…";
  $("#notify-dialog-loading").hidden = false;
  $("#notify-dialog-content").hidden = true;
  $("#notify-dialog-status").textContent = "";
  $("#notify-dialog-status").style.color = "";
  setNotifyDialogBusy(true);
  if (!notifyDlg.open) notifyDlg.showModal();
  let data;
  try {
    data = await api(`/api/projects/${id}/notifications`);
  } catch (e) {
    if (!notifyDlg.open) return;
    $("#notify-dialog-loading").textContent = `Could not load: ${e.message}`;
    $("#notify-dialog-status").textContent = e.message;
    $("#notify-dialog-status").style.color = "var(--bad)";
    return;
  }
  if (!notifyDlg.open) return;
  notifyProject = { id, name, defaults: data.defaults, project: data.project };
  setNotifyDialogBusy(false);
  renderNotifyDialog();
}

$("#notify-dialog-close").onclick = () => notifyDlg.close();
notifyDlg.addEventListener("close", () => {
  notifyProject = null;
  notifyDirty = false;
});

$("#notify-dialog-content").addEventListener("change", (e) => {
  if (!notifyProject || !e.target.matches("select")) return;
  notifyDirty = true;
  paintNotifyDialogEffective();
  const st = $("#notify-dialog-status");
  st.textContent = "unsaved changes";
  st.style.color = "";
});

async function saveNotifyDialog(reset) {
  if (!notifyProject) return;
  const id = notifyProject.id;
  const st = $("#notify-dialog-status");
  const body = reset
    ? { enabled: null, sound: null }
    : { enabled: notifyDialogValue("enabled"), sound: notifyDialogValue("sound") };
  setNotifyDialogBusy(true);
  try {
    const data = await api(`/api/projects/${id}/notifications`, { method: "PUT", body });
    if (!notifyDlg.open || !notifyProject || notifyProject.id !== id) return;
    notifyProject = { ...notifyProject, defaults: data.defaults, project: data.project };
    renderNotifyDialog();
    st.textContent = reset ? "reset to app defaults" : "saved";
    st.style.color = "var(--ok)";
    if (window.sadboxNotifications) window.sadboxNotifications.configChanged();
  } catch (err) {
    st.textContent = err.message;
    st.style.color = "var(--bad)";
  } finally {
    setNotifyDialogBusy(false);
  }
}
$("#notify-dialog-save").onclick = () => saveNotifyDialog(false);
$("#notify-dialog-reset").onclick = () => saveNotifyDialog(true);

window.addEventListener("sadbox:notifications-config", (e) => {
  const cfg = e.detail;
  if (notifyDlg?.open && notifyProject && cfg && cfg.projects && cfg.projects[notifyProject.id]) {
    const before = JSON.stringify({ defaults: notifyProject.defaults, project: notifyProject.project });
    const after = { defaults: cfg.defaults, project: cfg.projects[notifyProject.id] };
    const changed = before !== JSON.stringify(after);
    notifyProject = { ...notifyProject, ...after };
    if (changed && !notifyDirty) renderNotifyDialog();
    else paintNotifyDialogEffective();
  }
  paintNotificationPermissions();
});
window.addEventListener("sadbox:notifications-permission", paintNotificationPermissions);

// ---- settings: versions baked into the base image ----
// Order and labels match core/settings.ts and the image's tool list. A blank
// value means "latest at build time" (Node: the LTS line); nvm has a release
// of its own and always needs one.
const BASE_TOOL_FIELDS = [
  ["claude", "Claude Code"], ["omp", "omp"], ["opencode", "opencode"],
  ["bun", "Bun"], ["node", "Node.js"], ["nvm", "nvm"],
];
const AGENT_TOOL_FIELDS = BASE_TOOL_FIELDS.slice(0, 4); // updateable in a VM
const BASE_NVM_FALLBACK = "v0.40.8";
let basePins = {};
let baseToolVersions = {}; // key -> { image, latest }

function readBasePinsFromForm() {
  const out = {};
  document.querySelectorAll("#settings-base-tools [data-base-tool]").forEach((i) => {
    out[i.dataset.baseTool] = i.value.trim();
  });
  return out;
}

function renderSettingsBaseTools() {
  const el = $("#settings-base-tools");
  if (!el) return;
  el.innerHTML = BASE_TOOL_FIELDS.map(([key, label]) => {
    const v = baseToolVersions[key] || {};
    const meta = [v.image ? `image ${escapeHtml(v.image)}` : "image —", v.latest ? `latest ${escapeHtml(v.latest)}` : ""]
      .filter(Boolean).join(" · ");
    const placeholder = key === "node" ? "LTS" : key === "nvm" ? BASE_NVM_FALLBACK : "latest";
    return `<label class="base-tool-row">
      <span class="bt-meta"><b>${label}</b><span class="hint">${meta}</span></span>
      <input data-base-tool="${key}" value="${escapeHtml(basePins[key] || "")}" placeholder="${placeholder}"
        spellcheck="false" autocomplete="off">
    </label>`;
  }).join("");
}

/** The versions in the current base image and the latest releases, shown beside
 *  each pin. Both endpoints are cached; a failure leaves what is already shown. */
async function loadBaseToolVersions(force = false) {
  try {
    const [image, latest] = await Promise.all([
      api(`/api/toolchain${force ? "?refresh=1" : ""}`),
      api(`/api/tools/latest${force ? "?refresh=1" : ""}`),
    ]);
    const inImage = Object.fromEntries(((image && image.tools) || []).map((t) => [t.key, t.version]));
    const newest = Object.fromEntries((latest || []).map((t) => [t.key, t.latest]));
    baseToolVersions = {};
    for (const [key] of BASE_TOOL_FIELDS) baseToolVersions[key] = { image: inImage[key], latest: newest[key] };
  } catch {}
  renderSettingsBaseTools();
}

$("#settings-base-save").onclick = async () => {
  const st = $("#settings-base-status");
  try {
    const s = await api("/api/settings", { method: "PUT", body: { baseTools: readBasePinsFromForm() } });
    basePins = { ...(s.baseTools || {}) };
    renderSettingsBaseTools();
    st.textContent = "saved — new VMs rebuild the image on their next create; Rebuild image now to do it here";
    st.style.color = "var(--ok)";
  } catch (err) {
    st.textContent = err.message;
    st.style.color = "var(--bad)";
  }
};

$("#settings-base-build").onclick = async () => {
  const st = $("#settings-base-status");
  const btn = $("#settings-base-build");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Rebuilding…";
  st.style.color = "";
  st.textContent = "building the base image — this can take a few minutes";
  try {
    await api("/api/base-image/build", { method: "POST", body: {} });
    st.textContent = "base image rebuilt — new VMs use it; Rebuild a project to move it over";
    st.style.color = "var(--ok)";
    baseToolchain = null; // the panel's copy is from the old image
    baseToolchainAt = 0;
    await loadBaseToolchain(true).catch(() => {});
    await loadBaseToolVersions(true);
  } catch (err) {
    st.textContent = err.message;
    st.style.color = "var(--bad)";
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
};

/** Install the pinned agent-tool versions in every running VM, one tool at a
 *  time (the supervisor allows one update per VM). Node/nvm are left to the
 *  image: changing the interpreter under running agents is a Rebuild's job. */
$("#settings-base-apply").onclick = async () => {
  const st = $("#settings-base-status");
  const pins = readBasePinsFromForm();
  const tools = AGENT_TOOL_FIELDS.filter(([key]) => pins[key]);
  if (!tools.length) {
    st.textContent = "nothing to apply — pin a version for Claude Code, omp, opencode or Bun first";
    st.style.color = "var(--bad)";
    return;
  }
  let running;
  try { running = (await api("/api/projects")).filter((p) => p.state === "running"); }
  catch (err) { st.textContent = err.message; st.style.color = "var(--bad)"; return; }
  if (!running.length) { st.textContent = "no running VMs"; st.style.color = ""; return; }
  if (!(await sadboxConfirm(`Install ${tools.map(([, label]) => label).join(", ")} at the pinned versions in ${running.length} running VM(s)?\n\nThis runs one tool at a time and can take several minutes.`, {
    title: "Apply tool pins", confirmText: "Install",
  }))) return;
  const btn = $("#settings-base-apply");
  btn.disabled = true;
  const failures = [];
  try {
    for (const p of running) {
      for (const [key, label] of tools) {
        st.textContent = `${p.name}: ${label} → ${pins[key]}…`;
        st.style.color = "";
        try {
          await api(`/api/projects/${p.id}/tools/${key}/update`, { method: "POST", body: { version: pins[key] } });
        } catch (err) {
          failures.push(`${p.name} ${label}: ${err.message}`);
        }
      }
    }
    st.textContent = failures.length
      ? `${failures.length} update(s) failed — see the alert`
      : "pinned versions installed in every running VM";
    st.style.color = failures.length ? "var(--bad)" : "var(--ok)";
  } finally {
    btn.disabled = false;
  }
  if (failures.length) await sadboxAlert(`Some updates did not finish:\n\n${failures.join("\n")}`, { title: "Some updates did not finish" });
};

$("#settings-flags").addEventListener("change", async (e) => {
  const cb = e.target.closest("[data-flag]");
  if (!cb) return;
  const flag = settingsFlags.find((f) => f.key === cb.dataset.flag);
  if (!flag) return;
  if (cb.checked && flag.confirm && !(await sadboxConfirm(`Enable ${flag.label} on this host?\n\n${flag.help}`, {
    title: `Enable ${flag.label}`, confirmText: "Enable",
  }))) {
    cb.checked = false;
    return;
  }
  const st = $("#settings-flags-status");
  try {
    const s = await api("/api/settings", { method: "PUT", body: { flags: { [flag.key]: cb.checked } } });
    settingsFlags = s.flags || settingsFlags;
    renderFlags();
    st.textContent = "saved";
    st.style.color = "var(--ok)";
  } catch (err) {
    cb.checked = flag.value;
    st.textContent = err.message;
    st.style.color = "var(--bad)";
  }
});

// ---- global network allow / deny list (Settings page) ----
async function loadGlobalRules() {
  const el = $("#settings-rules");
  if (!el) return;
  let rules = [];
  try { rules = await api("/api/net/rules"); } catch (e) {
    el.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return;
  }
  el.innerHTML = rules.length
    ? rules.map((r) => {
        const parts = [r.host];
        if (r.path) parts.push("path:" + r.path);
        if (r.method) parts.push(r.method);
        const exp = r.expires_at ? ` <span class="hint">until ${fmtClock(Date.parse(r.expires_at))}</span>` : "";
        return `<div class="rule">
          <span class="ract ${r.action}">${r.action}</span>
          <span class="rspec">${escapeHtml(parts.join(" · "))}${exp}</span>
          <button class="link-del" data-del-grule="${r.id}" title="delete">✕</button>
        </div>`;
      }).join("")
    : `<div class="empty">no global rules — every VM prompts for approval on first use of a host</div>`;
}

$("#settings-rules").onclick = async (e) => {
  const b = e.target.closest("[data-del-grule]");
  if (!b) return;
  try { await api(`/api/net/rules/${b.dataset.delGrule}`, { method: "DELETE" }); } catch (err) { await sadboxAlert(err.message); }
  loadGlobalRules();
};
$("#settings-rule-add").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const st = $("#settings-rule-status");
  try {
    await api("/api/net/rules", {
      method: "POST",
      body: { action: f.get("action"), host: f.get("host"), path: f.get("path") || undefined, method: f.get("method") || undefined },
    });
    e.target.reset();
    st.textContent = "added";
    st.style.color = "var(--ok)";
    loadGlobalRules();
  } catch (err) { st.textContent = err.message; st.style.color = "var(--bad)"; }
};
$("#settings-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const s = await api("/api/settings", {
      method: "PUT",
      body: {
        defaultCpus: Number(f.get("defaultCpus")),
        defaultMemoryMB: Number(f.get("defaultMemoryMB")),
        defaultDiskGB: Number(f.get("defaultDiskGB")),
        projectSort: f.get("projectSort"),
        restoreWorkspace: f.get("restoreWorkspace") === "on",
        resumeAgents: f.get("resumeAgents") === "on",
        contextCompactPercent: Number(f.get("contextCompactPercent")),
      },
    });
    const form = $("#settings-form");
    form.defaultCpus.value = s.defaultCpus;
    form.defaultMemoryMB.value = s.defaultMemoryMB;
    form.defaultDiskGB.value = s.defaultDiskGB;
    paintProjectSort(s.projectSort);
    form.restoreWorkspace.checked = s.restoreWorkspace !== false;
    form.resumeAgents.checked = s.resumeAgents !== false;
    form.contextCompactPercent.value = s.contextCompactPercent;
    paintContextThreshold();
    $("#settings-status").textContent = "saved — resources apply to new projects; project order applies now; context threshold updates open pages; workspace restore on the next start";
    $("#settings-status").style.color = "var(--ok)";
    refreshNavTree().catch(() => {});
  } catch (err) {
    $("#settings-status").textContent = err.message;
    $("#settings-status").style.color = "var(--bad)";
  }
};

$("#create-form").onsubmit = async (e) => {
  e.preventDefault();
  if (createBusy) return;
  const form = e.target;
  const f = new FormData(form);
  const mode = f.get("srcMode") || "local";
  let sourcePath, git;
  let empty = false;
  if (mode === "empty") {
    // nothing to seed: repositories are cloned from the terminal
    empty = true;
  } else if (mode === "git") {
    // clone-in-VM mode: the git remote IS the source; no local folder
    git = { remote: (f.get("cloneRemote") || "").trim(), token: (f.get("cloneToken") || "").trim() || undefined };
  } else {
    sourcePath = (f.get("sourcePath") || "").trim();
    git = f.get("gitEnabled") && f.get("gitRemote")
      ? { remote: f.get("gitRemote").trim(), token: (f.get("gitToken") || "").trim() || undefined }
      : undefined;
  }

  // The form turns into progress immediately; the POST below can take minutes.
  startCreateProgress(normProjectName(f.get("name")), mode, Date.now());
  try {
    const created = await api("/api/projects", {
      method: "POST",
      body: {
        name: f.get("name"),
        sourcePath, // undefined ⇒ backend clones the git remote instead
        empty,
        apps: (f.get("apps") || "").split(",").map((s) => s.trim()).filter(Boolean),
        optionalApps: [...form.querySelectorAll("input[name=optionalApp]:checked")].map((c) => c.value),
        secretIds: [...form.querySelectorAll("input[name=secret]:checked")].map((c) => c.value),
        git,
      },
    });
    createWatch?.stop();
    createBusy = false;
    resetCreateProgress();
    form.reset();
    $("#git-fields").hidden = true;
    syncSrcMode();
    refreshProjects().catch(() => {});
    closeCreateForm();
    // select it: route() opens the detail view and marks it in the nav
    location.hash = `project/${created.id}`;
  } catch (err) {
    // pick up the last events before the watcher goes quiet, including the
    // command output that says why a clone failed
    try { await createWatch?.drain(); } catch {}
    createWatch?.stop();
    $("#cp-phase").textContent = "Could not create the project";
    $("#cp-error").textContent = err.message;
    $("#cp-error").hidden = false;
    $("#cp-actions").hidden = false;
  }
};


function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---- project detail view ----
const fmtBytes = (n) => {
  if (n == null) return "—";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
};
const fmtDur = (s) => {
  if (s == null) return "—";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const bar = (used, total) => {
  if (!total) return "";
  const pct = Math.min(100, Math.round((used / total) * 100));
  return `<div class="bar"><div class="bar-fill" style="width:${pct}%"></div></div><span class="bar-label">${pct}%</span>`;
};

function skeletonPanel(rows) {
  const lines = Array.from({ length: rows }, () =>
    `<dt><span class="sk sk-line" style="width:${50 + Math.floor(Math.random() * 30)}%"></span></dt>
     <dd><span class="sk sk-line" style="width:${40 + Math.floor(Math.random() * 40)}%"></span></dd>`).join("");
  return `<div class="panel stat skeleton">
    <h3><span class="sk sk-line" style="width:40%"></span></h3>
    <dl>${lines}</dl>
  </div>`;
}
function skeletonNet() {
  const lines = (n, w) => Array.from({ length: n }, () =>
    `<span class="sk sk-line" style="width:${w()}%;margin-bottom:8px"></span>`).join("");
  return `<div class="panel net-panel skeleton">
    <div class="net-head"><h3><span class="sk sk-line" style="width:90px"></span></h3></div>
    <div class="net-section">
      <div class="net-subhead"><span class="sk sk-line" style="width:120px"></span></div>
      ${lines(3, () => 55 + Math.floor(Math.random() * 35))}
    </div>
    <div class="net-section">
      <div class="net-subhead"><span class="sk sk-line" style="width:100px"></span></div>
      ${lines(5, () => 100)}
    </div>
  </div>`;
}
function showDetailSkeleton() {
  clearDetailStale();
  $("#detail-name").innerHTML = `<span class="sk sk-line" style="width:90px;display:inline-block"></span>`;
  // #detail-actions survives a view change, so go through setHtml: its
  // "same HTML, skip" cache must match what is on screen. A direct innerHTML
  // write would leave the cache holding the previous project's buttons, and
  // returning to that project would then skip the paint and leave the skeleton
  // in place until a page reload.
  setHtml($("#detail-actions"), Array.from({ length: 5 }, () =>
    `<span class="sk sk-btn"></span>`).join(""));
  // #detail-stats is refreshed on a timer; #detail-net is a persistent panel fed
  // live by SSE — keep them separate so the poll never wipes the network view.
  // Replacing the body also replaces those panels, so their caches go with them.
  $("#detail-body").innerHTML =
    `<div class="sync-result" role="status" aria-live="polite"></div>
     <div id="detail-stats">
       <div class="loading-bar"><span class="spinner"></span> Loading VM details…</div>
       <div class="detail-grid">${skeletonPanel(6) + skeletonPanel(5) + skeletonPanel(4)}</div>
     </div>
     <div id="detail-graph"></div>
     <div id="detail-sessions"></div>
     <div class="detail-columns">
       <div id="detail-tools"></div>
       <div id="detail-conn"></div>
     </div>
     <div id="detail-checkpoints"></div>
     <div id="detail-net">${skeletonNet()}</div>`;
}

// ---- live resource usage graph (CPU, memory, disk) ----
// The detail page already refreshes every 4 s; this smaller endpoint is polled
// faster and feeds a rolling 3-minute graph without running the guest probe.
const RESOURCE_METRICS = [
  { key: "cpu", label: "CPU", color: "#5b8cff" },
  { key: "mem", label: "Memory", color: "#3ecf8e" },
  { key: "disk", label: "Disk", color: "#f5b544" },
  { key: "net", label: "Network", color: "#c084fc" },
];
const RESOURCE_SAMPLES = 120; // ~3 minutes at 1.5 s
const RESOURCE_RANGES = {
  "3m": { ms: 3 * 60_000, axis: ["-3m", "-2m", "-1m", "now"] },
  "15m": { ms: 15 * 60_000, axis: ["-15m", "-10m", "-5m", "now"] },
  "1h": { ms: 60 * 60_000, axis: ["-1h", "-40m", "-20m", "now"] },
  "12h": { ms: 12 * 60 * 60_000, axis: ["-12h", "-8h", "-4h", "now"] },
};
let resourceRange = "3m";
let resourceView = { cpu: [], mem: [], disk: [], net: [] }; // longer ranges
let resourceViewLoading = false;
let resourceViewDirty = false;
let resourceTimer = null;
let resourceBusy = false;
let lastResource = null;
let netLast = null; // the previous cumulative network counters, for a rate
let resourceHistory = { id: null, cpu: [], mem: [], disk: [], net: [] };
const resourceHover = new Map(); // key -> { x, clientX, clientY }

const pctOf = (used, total) => {
  if (used == null || total == null || !Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, (used / total) * 100));
};
const fmtRate = (n) => (n == null ? "—" : `${fmtBytes(n)}/s`);
const activeResourceSamples = (key) => (resourceRange === "3m" ? resourceHistory[key] : resourceView[key]);
const activeResourceMs = () => RESOURCE_RANGES[resourceRange].ms;
const niceRateMax = (samples, windowMs) => {
  const from = Date.now() - windowMs;
  let max = 0;
  for (const s of samples) if (s.t >= from && s.v != null) max = Math.max(max, s.v);
  if (!(max > 1)) return 1;
  const base = 10 ** Math.floor(Math.log10(max));
  const n = max / base;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * base;
};

const resourceWindow = (windowMs = activeResourceMs()) => {
  const now = Date.now();
  return { now, from: now - windowMs };
};
const sampleX = (t, from, w, windowMs) => ((t - from) / windowMs) * w;

function nearestResourceSample(samples, x, w, windowMs = activeResourceMs()) {
  const { from } = resourceWindow(windowMs);
  const target = from + (Math.max(0, Math.min(w, x)) / w) * windowMs;
  let best = null;
  for (const s of samples) {
    if (s.t < from) continue;
    if (!best || Math.abs(s.t - target) < Math.abs(best.t - target)) best = s;
  }
  return best;
}

function stopResourceWatch() {
  if (resourceTimer) clearInterval(resourceTimer);
  resourceTimer = null;
  resourceBusy = false;
  resourceViewLoading = false;
  resourceHover.clear();
  for (const m of RESOURCE_METRICS) hideResourceTip(m.key);
}

function resourcePanelHtml() {
  const axis = RESOURCE_RANGES[resourceRange].axis.map((l) => `<span>${l}</span>`).join("");
  const ranges = Object.keys(RESOURCE_RANGES).map((key) =>
    `<button type="button" class="rg-rbtn${resourceRange === key ? " on" : ""}" data-rg-range="${key}" title="last ${key}">${key}</button>`).join("");
  return `<div class="panel resource-graph">
    <div class="rg-head">
      <h3>Resources</h3>
      <div class="rg-range" role="group" aria-label="Time range">${ranges}</div>
      <span id="rg-state" class="hint" style="margin-left:auto">connecting…</span>
    </div>
    <div class="rg-grid">${RESOURCE_METRICS.map((m) => `
      <div class="rg-metric rg-${m.key}">
        <div class="rg-top">
          <span class="rg-label">${m.label}</span>
          ${m.key === "mem"
            ? `<span class="rg-value"><span id="rg-mem-now">—</span><span id="rg-mem-action"></span></span>`
            : m.key === "cpu"
              ? `<span class="rg-value"><span id="rg-cpu-now">—</span><span id="rg-cpu-action"></span></span>`
              : `<span id="rg-${m.key}-now" class="rg-value">—</span>`}
        </div>
        <canvas id="rg-${m.key}" class="rg-canvas" width="360" height="97"></canvas>
        <div class="rg-axis">${axis}</div>
        <div id="rg-${m.key}-tip" class="rg-tip" hidden></div>
      </div>`).join("")}</div>
  </div>`;
}

function pushResourceSample(key, value, t, extra = {}) {
  const sample = { t, v: value == null ? null : Math.max(0, Math.min(100, value)), ...extra };
  const a = resourceHistory[key];
  a.push(sample);
  if (a.length > RESOURCE_SAMPLES) a.shift();
  if (resourceRange !== "3m") {
    const view = resourceView[key];
    if (!view.length || t - view[view.length - 1].t >= 5_000) {
      view.push({ ...sample });
      const from = Date.now() - activeResourceMs();
      while (view.length && view[0].t < from) view.shift();
      resourceViewDirty = true;
    }
  }
}

function drawSpark(canvas, samples, color, key, max = 100, maxLabel = "", windowMs = activeResourceMs()) {
  if (!canvas) return;
  const w = canvas.clientWidth || 0, h = canvas.clientHeight || 0;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(255,255,255,0.06)";
  ctx.lineWidth = 1;
  for (const p of [0.25, 0.5, 0.75]) {
    const y = Math.round(h - p * h) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  if (maxLabel) {
    ctx.fillStyle = "rgba(160,160,185,0.65)";
    ctx.font = "9px system-ui, -apple-system, sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText(maxLabel, 2, 2);
  }
  const { from } = resourceWindow(windowMs);
  const visible = samples.filter((s) => s.t >= from);
  const segs = [];
  let seg = [];
  for (const s of visible) {
    if (s.v == null) {
      if (seg.length) { segs.push(seg); seg = []; }
      continue;
    }
    seg.push({ x: sampleX(s.t, from, w, windowMs), y: h - (Math.min(max, Math.max(0, s.v)) / max) * h });
  }
  if (seg.length) segs.push(seg);
  for (const s of segs) {
    if (s.length === 1) {
      ctx.beginPath();
      ctx.arc(s[0].x, s[0].y, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(s[0].x, s[0].y);
    for (let i = 1; i < s.length; i++) ctx.lineTo(s[i].x, s[i].y);
    ctx.lineTo(s[s.length - 1].x, h);
    ctx.lineTo(s[0].x, h);
    ctx.closePath();
    ctx.globalAlpha = 0.12;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(s[0].x, s[0].y);
    for (let i = 1; i < s.length; i++) ctx.lineTo(s[i].x, s[i].y);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  const hover = key ? resourceHover.get(key) : null;
  if (hover) {
    const s = nearestResourceSample(samples, hover.x, w, windowMs);
    if (s) {
      const x = sampleX(s.t, from, w, windowMs);
      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.setLineDash([]);
      if (s.v != null) {
        ctx.beginPath();
        ctx.arc(x, h - (Math.min(max, Math.max(0, s.v)) / max) * h, 3, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = "#0b0b11";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
  }
}

function hideResourceTip(key) {
  const tip = document.getElementById(`rg-${key}-tip`);
  if (tip) tip.hidden = true;
}

function updateResourceTip(key) {
  const hover = resourceHover.get(key);
  const canvas = document.getElementById(`rg-${key}`);
  const tip = document.getElementById(`rg-${key}-tip`);
  if (!hover || !canvas || !tip) return;
  const s = nearestResourceSample(activeResourceSamples(key), hover.x, canvas.clientWidth || 0, activeResourceMs());
  if (!s) { tip.hidden = true; return; }
  const time = new Date(s.t).toLocaleTimeString();
  const text = s.v == null ? `${time} · ${s.running ? "collecting…" : "VM stopped"}`
    : key === "cpu" ? `${time} · ${s.v.toFixed(1)}% of ${s.cpus ?? lastResource?.cpus ?? "?"} vCPU`
    : key === "net" ? `${time} · ↓ ${fmtRate(s.rx)}/s · ↑ ${fmtRate(s.tx)}/s`
    : `${time} · ${fmtBytes(s.used)} / ${fmtBytes(s.total)} (${s.v.toFixed(0)}%)`;
  tip.textContent = text;
  tip.hidden = false;
  tip.style.left = `${Math.min(hover.clientX + 12, window.innerWidth - 220)}px`;
  tip.style.top = `${Math.min(hover.clientY + 12, window.innerHeight - 48)}px`;
}

function paintResourceGraph(r, redraw = true, onlyKey = null) {
  const stateEl = $("#rg-state");
  const running = r?.running === true;
  const windowMs = activeResourceMs();
  const samples = (key) => activeResourceSamples(key);
  if (stateEl) {
    const conn = r?.connection?.state;
    stateEl.textContent = r == null ? "connecting…"
      : !running ? (r.state === "stopped" ? "VM stopped" : `VM ${r.state}`)
      : conn === "disconnected" ? "VM not responding — reconnecting…"
      : conn === "reconnecting" ? "reconnecting…"
      : resourceRange !== "3m" && resourceViewLoading ? "loading history…"
      : resourceRange !== "3m" && !samples("cpu").length ? "collecting history…"
      : r.pending ? "sampling…" : "live";
  }
  const d = lastDetail?.id === resourceHistory.id ? lastDetail : null;
  const netSample = samples("net").at(-1);
  const diskPct = running ? pctOf(r.diskUsedBytes, r.diskTotalBytes) : null;
  const workdir = d?.resources.workdirBytes;
  const now = {
    cpu: running && r.cpuPercent != null
      ? `${r.cpuPercent.toFixed(1)}% of ${r.cpus ?? "?"} vCPU${r.numProcesses != null ? ` · ${r.numProcesses} proc` : ""}`
      : "—",
    mem: running && r.memoryUsageBytes != null && r.memoryLimitBytes
      ? `${fmtBytes(r.memoryUsageBytes)} / ${fmtBytes(r.memoryLimitBytes)}` : "—",
    disk: running && r.diskUsedBytes != null && r.diskTotalBytes
      ? `${fmtBytes(r.diskUsedBytes)} / ${fmtBytes(r.diskTotalBytes)}${diskPct != null ? ` (${diskPct.toFixed(0)}%)` : ""}${workdir != null ? ` · workdir ${fmtBytes(workdir)}` : ""}`
      : "—",
    net: running && netSample?.v != null
      ? `↓ ${fmtRate(netSample.rx)}/s · ↑ ${fmtRate(netSample.tx)}/s` : "—",
  };
  const memAction = document.getElementById("rg-mem-action");
  if (memAction) {
    memAction.innerHTML = d && ["running", "stopped"].includes(d.state) && !powerBusy.has(d.id)
      ? `<button class="mini" data-memory="${d.id}" data-name="${escapeHtml(d.name)}" data-mb="${d.resources.memoryMB ?? ""}" data-running="${d.state === "running" ? 1 : 0}" title="Give this VM more (or less) memory" aria-label="Change memory">${ICON.edit}</button>`
      : "";
  }
  const cpuAction = document.getElementById("rg-cpu-action");
  if (cpuAction) {
    cpuAction.innerHTML = d && ["running", "stopped"].includes(d.state) && !powerBusy.has(d.id)
      ? `<button class="mini" data-cpus="${d.id}" data-name="${escapeHtml(d.name)}" data-cpu-count="${d.cpus ?? d.resources.cpus ?? ""}" data-running="${d.state === "running" ? 1 : 0}" title="Give this VM more (or fewer) CPUs" aria-label="Change CPUs">${ICON.edit}</button>`
      : "";
  }
  const netMax = redraw ? niceRateMax(samples("net"), windowMs) : 0;
  for (const m of RESOURCE_METRICS) {
    if (onlyKey && m.key !== onlyKey) continue; // hover: redraw the canvas under the pointer only
    const el = document.getElementById(`rg-${m.key}-now`);
    if (el) el.textContent = now[m.key];
    if (!redraw) continue;
    const max = m.key === "net" ? netMax : 100;
    drawSpark(document.getElementById(`rg-${m.key}`), samples(m.key), m.color, m.key, max,
      m.key === "net" ? fmtRate(netMax) : "100%", windowMs);
    if (resourceHover.has(m.key)) updateResourceTip(m.key);
  }
}

function applyResources(id, r) {
  if (resourceHistory.id !== id || !r) return;
  const prevState = lastResource?.state;
  const prevConnection = lastResource?.connection?.state;
  lastResource = r;
  {
    const t = Date.now();
    let netRate = null;
    if (r.running && r.networkRxBytes != null && r.networkTxBytes != null) {
      if (netLast && t > netLast.t) {
        const dt = (t - netLast.t) / 1000;
        const rx = Math.max(0, r.networkRxBytes - netLast.rx) / dt;
        const tx = Math.max(0, r.networkTxBytes - netLast.tx) / dt;
        netRate = { rx, tx, total: rx + tx };
      }
      netLast = { t, rx: r.networkRxBytes, tx: r.networkTxBytes };
    } else {
      netLast = null;
    }
    const runningExtra = { running: true };
    if (r.running) {
      pushResourceSample("cpu", r.cpuPercent, t, { ...runningExtra, cpus: r.cpus });
      pushResourceSample("mem", pctOf(r.memoryUsageBytes, r.memoryLimitBytes), t,
        { ...runningExtra, used: r.memoryUsageBytes, total: r.memoryLimitBytes });
      pushResourceSample("disk", pctOf(r.diskUsedBytes, r.diskTotalBytes), t,
        { ...runningExtra, used: r.diskUsedBytes, total: r.diskTotalBytes });
      pushResourceSample("net", netRate?.total ?? null, t,
        netRate ? { ...runningExtra, rx: netRate.rx, tx: netRate.tx } : runningExtra);
    } else {
      const stopped = { running: false };
      pushResourceSample("cpu", null, t, stopped);
      pushResourceSample("mem", null, t, stopped);
      pushResourceSample("disk", null, t, stopped);
      pushResourceSample("net", null, t, stopped);
    }
    paintResourceGraph(r, resourceRange === "3m" || resourceViewDirty);
    resourceViewDirty = false;
  }
  // a VM that stopped/started elsewhere, or lost/regained its connection,
  // still updates the header and status card
  if (liveProject === id && prevState && r.state && prevState !== r.state) scheduleDetailRefresh(id);
  if (liveProject === id && prevConnection && r.connection?.state && prevConnection !== r.connection.state) scheduleDetailRefresh(id);
}

async function pollResources(id) {
  if (resourceBusy || location.hash !== `#project/${id}`) return;
  resourceBusy = true;
  try {
    const r = await api(`/api/projects/${id}/resources`);
    applyResources(id, r);
  } catch {}
  finally { resourceBusy = false; }
}

function historyToView(samples) {
  const view = { cpu: [], mem: [], disk: [], net: [] };
  const cpus = lastResource?.cpus ?? null;
  let prev = null;
  for (const row of samples) {
    const t = row.ts;
    view.cpu.push({ t, v: row.cpu, running: true, cpus });
    view.mem.push({ t, v: pctOf(row.memUsed, row.memLimit), running: true, used: row.memUsed, total: row.memLimit });
    view.disk.push({ t, v: pctOf(row.diskUsed, row.diskTotal), running: true, used: row.diskUsed, total: row.diskTotal });
    let rx = null, tx = null, netV = null;
    if (prev && t > prev.ts && row.netRx != null && row.netTx != null && prev.netRx != null && prev.netTx != null) {
      const dt = (t - prev.ts) / 1000;
      rx = Math.max(0, row.netRx - prev.netRx) / dt;
      tx = Math.max(0, row.netTx - prev.netTx) / dt;
      netV = rx + tx;
    }
    view.net.push({ t, v: netV, running: true, rx, tx });
    prev = row;
  }
  return view;
}

function mergeLiveIntoView(range) {
  for (const key of ["cpu", "mem", "disk", "net"]) {
    const view = resourceView[key];
    const last = view.length ? view[view.length - 1].t : 0;
    for (const s of resourceHistory[key]) if (s.t > last) view.push({ ...s });
    const from = Date.now() - RESOURCE_RANGES[range].ms;
    while (view.length && view[0].t < from) view.shift();
  }
}

async function loadResourceHistory(range) {
  const id = resourceHistory.id;
  if (!id) return;
  try {
    const res = await api(`/api/projects/${id}/resources/history?range=${range}`);
    if (resourceRange !== range || resourceHistory.id !== id) return;
    resourceView = historyToView(res.samples || []);
    mergeLiveIntoView(range);
    resourceViewLoading = false;
    paintResourceGraph(lastResource);
  } catch {
    if (resourceRange === range) {
      resourceViewLoading = false;
      paintResourceGraph(lastResource);
    }
  }
}

function setResourceRange(range) {
  if (!RESOURCE_RANGES[range] || range === resourceRange) return;
  resourceRange = range;
  const host = $("#detail-graph");
  if (host) {
    host.querySelectorAll("[data-rg-range]").forEach((b) => b.classList.toggle("on", b.dataset.rgRange === range));
    const axis = RESOURCE_RANGES[range].axis.map((l) => `<span>${l}</span>`).join("");
    host.querySelectorAll(".rg-axis").forEach((el) => { el.innerHTML = axis; });
  }
  if (range === "3m") {
    resourceViewLoading = false;
    paintResourceGraph(lastResource);
    return;
  }
  resourceView = { cpu: [], mem: [], disk: [], net: [] };
  resourceViewLoading = true;
  paintResourceGraph(lastResource);
  void loadResourceHistory(range);
}

function startResourceWatch(id) {
  stopResourceWatch();
  resourceRange = "3m";
  resourceView = { cpu: [], mem: [], disk: [], net: [] };
  resourceViewLoading = false;
  resourceHistory = { id, cpu: [], mem: [], disk: [], net: [] };
  resourceHover.clear();
  lastResource = null;
  netLast = null;
  const host = $("#detail-graph");
  if (host) {
    host.innerHTML = resourcePanelHtml();
    host.querySelectorAll("[data-rg-range]").forEach((b) => { b.onclick = () => setResourceRange(b.dataset.rgRange); });
    let hoverFrame = 0;
    const paintHover = (key) => {
      if (hoverFrame) return;
      hoverFrame = requestAnimationFrame(() => { hoverFrame = 0; paintResourceGraph(lastResource, true, key); });
    };
    host.querySelectorAll("canvas.rg-canvas").forEach((canvas) => {
      const key = canvas.id.slice("rg-".length);
      canvas.addEventListener("pointermove", (e) => {
        const rect = canvas.getBoundingClientRect();
        resourceHover.set(key, { x: e.clientX - rect.left, clientX: e.clientX, clientY: e.clientY });
        paintHover(key); // at most once a frame (S-05)
      });
      canvas.addEventListener("pointerleave", () => {
        resourceHover.delete(key);
        hideResourceTip(key);
        paintResourceGraph(lastResource, true, key);
      });
    });
  }
  paintResourceGraph(null);
  if (liveProject === id) return; // samples arrive on the stream (A-04)
  const tick = async () => {
    if (location.hash !== `#project/${id}`) { stopResourceWatch(); return; }
    if (document.hidden) return; // an unseen graph needs no samples
    await pollResources(id);
  };
  resourceTimer = setInterval(tick, 1500);
  tick();
}

async function openDetail(id) {
  api(`/api/projects/${encodeURIComponent(id)}/used`, { method: "POST", body: {} }).catch(() => {});
  if (sessionsDlg?.open) sessionsDlg.close(); // a dialog belongs to the project it was opened on
  showDetailSkeleton();
  startLive(id);
  startResourceWatch(id);
  loadLatestTools();
  clearInterval(latestTimer);
  latestTimer = setInterval(() => {
    if (location.hash === `#project/${id}`) loadLatestTools();
    else clearInterval(latestTimer);
  }, 5 * 60_000);
  openConnections(id);
  openNet(id);
  openSessions(id);
  await renderDetail(id);
  // The page may have moved on while the (slow) details request was out — do
  // not start (or steal) polling for a project that is no longer shown.
  if (location.hash === `#project/${id}`) startDetailPolling(id);
}

// Loading a project's details takes a few seconds (live VM stats), so a change
// to its connected folder is shown at once instead of waiting for that:
//   folderPending — a connect/disconnect is in flight (the row shows a spinner)
//   folderKnown   — its outcome, applied over any details that were requested
//                   before it happened and would otherwise flip the row back
let lastDetail = null;
let lastDetailAsked = 0; // a slower poll must not overwrite a newer answer (S-05)
let folderPending = null; // { id, label }
let folderKnown = null;   // { id, path: string | null, at: ms }

/** A poll that failed (a proxy hiccup, a laptop waking, a timeout) is not a
 *  dead project: keep the last reading up and say it is being retried. */
function showDetailStale(msg) {
  let el = document.getElementById("detail-stale");
  if (!el) {
    el = document.createElement("div");
    el.id = "detail-stale";
    el.style.cssText = "margin:0 0 10px;padding:7px 11px;border-radius:8px;background:#3a2f1d;color:#f0dcae;" +
      "border:1px solid #7a6a45;font:12px system-ui";
    const body = document.getElementById("detail-body");
    body?.parentElement?.insertBefore(el, body);
  }
  el.textContent = `⚠ ${msg} — showing the last reading, retrying…`;
}
function clearDetailStale() { document.getElementById("detail-stale")?.remove(); }

async function renderDetail(id, { refresh = false } = {}) {
  let d;
  const stats = $("#detail-stats") || $("#detail-body");
  const asked = Date.now();
  try {
    d = await api(`/api/projects/${id}/details${refresh ? "?refresh=1" : ""}`, {
      timeoutMs: refresh ? 30000 : 20000,
    });
  }
  catch (e) {
    if (location.hash !== `#project/${id}`) return; // the page moved on meanwhile
    if (lastDetail?.id === id) { showDetailStale(`connection lost (${e.message})`); return; }
    stats.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`;
    return;
  }
  if (location.hash !== `#project/${id}`) return; // a slow answer for a page we left
  // A user-asked refresh wins even if a poll answered just before it.
  if (!refresh && asked <= lastDetailAsked) return; // an older request answered after a newer one
  if (asked > lastDetailAsked) lastDetailAsked = asked;
  clearDetailStale();
  if (folderKnown && folderKnown.id === id && asked < folderKnown.at) {
    d.sync_path = folderKnown.path;
    d.sync_folder = d.source_path || folderKnown.path || "";
  }
  lastDetail = d;
  paintDetail(d);
  if (netId === id) setNetIsolation(d.live ? !!d.live.isolated : null);
  // usage and tool versions were still being read — the regular 4 s tick
  // picks them up, so do not hammer the VM a second later (Q-01)
  if (d.partial) {
    clearTimeout(partialTimer);
    partialTimer = setTimeout(() => { if (location.hash === `#project/${id}`) renderDetail(id); }, 10_000);
  }
}
let partialTimer = null;

/** Change the connected folder of a cloned project (path null = disconnect),
 *  with the row showing progress straight away. */
async function setSyncFolder(id, path) {
  folderPending = { id, label: path ? "Connecting…" : "Disconnecting…" };
  if (lastDetail?.id === id) paintDetail(lastDetail);
  try {
    const r = path
      ? await api(`/api/projects/${id}/sync-folder`, { method: "PUT", body: { path } })
      : await api(`/api/projects/${id}/sync-folder`, { method: "DELETE" });
    folderKnown = { id, path: r.sync_path, at: Date.now() };
    folderPending = null;
    if (lastDetail?.id === id) {
      lastDetail.sync_path = r.sync_path;
      lastDetail.sync_folder = lastDetail.source_path || r.sync_path || "";
      paintDetail(lastDetail);
    }
    if (r.hasBase === false) {
      await sadboxAlert(`Connected ${r.sync_path}.\n\nThis repository does not contain the commit the VM started from, so it looks like a different project. A sync will fetch the VM's branch there (${"refs/remotes/sadbox/…"}) but will not merge it into your files. If it is a clone of the same repository, run 'git pull' there first.`, { title: "Folder connected" });
    }
  } catch (err) {
    folderPending = null;
    if (lastDetail?.id === id) paintDetail(lastDetail);
    await sadboxAlert(err.message);
  }
}

// Optional-app install/update/remove for a project, by app id (kept across the
// 4 s detail repaints so a long apt run keeps its spinner and disabled button).
const appBusy = new Map(); // project id -> { app, action }

// ---- agent tool updates: latest releases + one-click update ----
const UPDATABLE_TOOLS = new Set(["claude", "omp", "opencode", "bun"]);
let latestTools = {}; // key -> { latest, error }
let latestToolsAt = 0;
const LATEST_TOOLS_TTL = 5 * 60_000;
let latestTimer = null;
const toolBusy = new Set(); // `${projectId}:${key}`

function toolVersionCmp(a, b) {
  const parts = (v) => String(v).replace(/^v/i, "").split(".").map((p) => {
    const m = /^(\d+)(.*)$/.exec(p);
    return m ? { n: Number(m[1]), s: m[2] } : { n: 0, s: p };
  });
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? { n: 0, s: "" }, y = pb[i] ?? { n: 0, s: "" };
    if (x.n !== y.n) return x.n > y.n ? 1 : -1;
    if (x.s !== y.s) {
      if (!x.s) return 1;
      if (!y.s) return -1;
      return x.s > y.s ? 1 : -1;
    }
  }
  return 0;
}

async function loadLatestTools(force = false) {
  if (!force && Date.now() - latestToolsAt < LATEST_TOOLS_TTL) return;
  try {
    const list = await api(`/api/tools/latest${force ? "?refresh=1" : ""}`);
    latestTools = Object.fromEntries(list.map((t) => [t.key, t]));
    latestToolsAt = Date.now();
  } catch {}
  if (lastDetail) paintTools(lastDetail);
}

function toolStateHtml(d, t) {
  if (toolBusy.has(`${d.id}:${t.key}`)) return `<span class="spinner"></span> <span class="hint">Updating…</span>`;
  if ([...toolBusy].some((k) => k.startsWith(`${d.id}:`))) return `<span class="hint">an update is running…</span>`;
  if (!UPDATABLE_TOOLS.has(t.key)) return `<span class="hint">from the image</span>`;
  const btn = `<button class="mini" data-update-tool="${t.key}" data-project="${d.id}">${t.version ? "Update" : "Install"}</button>`;
  const l = latestTools[t.key];
  if (!t.version) return `<span class="dim">not installed</span> ${btn}`;
  if (!l || !l.latest) return `<span class="hint" title="${escapeHtml(l?.error || "latest version not known yet")}">latest —</span> ${btn}`;
  const cmp = toolVersionCmp(t.version, l.latest);
  if (cmp >= 0) return `<span class="ok">${cmp > 0 ? "newer" : "up to date"}</span>`;
  return `<span class="warn">latest ${escapeHtml(l.latest)}</span> ${btn}`;
}

/** The agent tools in this VM that have a newer release than the one installed
 *  (an install of a missing tool is not counted: it is not an update). */
function toolUpdatesPending(d) {
  if (d.state !== "running" || !d.toolchain) return [];
  return d.toolchain.filter((t) => {
    if (!UPDATABLE_TOOLS.has(t.key) || !t.version) return false;
    const latest = latestTools[t.key]?.latest;
    return !!latest && toolVersionCmp(t.version, latest) < 0;
  });
}

function agentToolsHtml(d) {
  const tools = (d.toolchain || []).filter((t) => UPDATABLE_TOOLS.has(t.key));
  return `<div class="tool-grid">${tools.map((t) => `<div class="agent-tool">
    <div class="agent-tool-name"><b>${escapeHtml(t.label)}</b> <span class="tv">${t.version ? escapeHtml(t.version) : "—"}</span></div>
    <div class="agent-tool-state">${toolStateHtml(d, t)}</div>
  </div>`).join("")}</div>`;
}

function baseToolsHtml(d) {
  const tools = (d.toolchain || []).filter((t) => !UPDATABLE_TOOLS.has(t.key));
  return `<div class="base-tools">${tools.map((t) => `<span class="base-tool">
    <b>${escapeHtml(t.label)}</b> <span class="tv">${t.version ? escapeHtml(t.version) : "—"}</span>
  </span>`).join("")}</div>`;
}

function baseImageHtml(d) {
  const running = d.state === "running";
  const fromVm = running && d.toolchain;
  let tools = fromVm ? d.toolchain : baseToolchain?.tools;
  let filled = false;
  // A first probe can be partial (a slow tool hit its cap); the image still
  // knows the versions of the tools it ships, so fill those in.
  if (fromVm && baseToolchain?.tools) {
    const base = new Map(baseToolchain.tools.map((t) => [t.key, t]));
    tools = d.toolchain.map((t) => {
      if (t.version) return t;
      const b = base.get(t.key);
      if (!b?.version) return t;
      filled = true;
      return { ...t, version: b.version };
    });
  }
  let note = "";
  if (fromVm) note = filled ? "probed from this VM; some from the base image" : "probed from this VM";
  else if (tools) note = running
    ? (d.partial ? "from the base image; the VM probe is still running" : "from the base image; the VM did not answer the probe")
    : "from the base image — start the VM to confirm what it has";
  const body = tools
    ? baseToolsHtml({ toolchain: tools })
    : `<span class="hint">${running
        ? (d.partial ? "checking…" : "could not probe")
        : baseToolchainError ? `could not read the base image (${escapeHtml(baseToolchainError)})` : "reading the base image…"}</span>`;
  return `<div class="panel stat base-image">
    <h3>Base image</h3>
    <dl><dt>Image</dt><dd class="mono">${escapeHtml(d.image)}</dd></dl>
    <div class="net-section">
      <div class="net-subhead">Tools from the image <span class="hint">${escapeHtml(note)}</span></div>
      ${body}
      <dl class="tools-extra"><dt>Extra apt</dt><dd>${d.apps.length ? d.apps.map(escapeHtml).join(", ") : "none"}</dd></dl>
    </div>
    <p class="hint">Display-only: these come from the VM image. <code>sadbox update</code> (or <code>sadbox setup</code>) and a Rebuild refresh them.</p>
  </div>`;
}

function paintTools(d) {
  const el = $("#detail-tools");
  if (!el) return;
  setHtml(el, toolsAndAppsHtml(d));
  renderToolsAsks();
}

function renderToolsAsks() {
  const el = $("#tools-asks");
  if (!el) return;
  if (!netModel.pending.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="tools-asks">
    <div class="tools-asks-head">⚠ Network approval needed <span class="hint">a request from this VM is waiting</span></div>
    ${pendingHtml()}
  </div>`;
}

async function updateToolFromUi(key, projectId) {
  const lock = `${projectId}:${key}`;
  if ([...toolBusy].some((k) => k.startsWith(`${projectId}:`))) return;
  toolBusy.add(lock);
  if (lastDetail?.id === projectId) paintTools(lastDetail);
  try {
    const r = await api(`/api/projects/${projectId}/tools/${key}/update`, { method: "POST", body: {} });
    if (lastDetail?.id === projectId && r.tools) lastDetail.toolchain = r.tools;
    if (location.hash === `#project/${projectId}`) await renderDetail(projectId);
    loadLatestTools(true);
  } catch (err) {
    await sadboxAlert(err.message);
  } finally {
    toolBusy.delete(lock);
    if (lastDetail?.id === projectId) paintTools(lastDetail);
  }
}

/** Update every outdated agent tool in this VM. The supervisor allows one
 *  update per VM at a time, so they run one after another rather than in
 *  parallel; the panel keeps a spinner on each and reports failures at the end.
 *  Only offered when more than one tool has a newer release. */
async function updateAllTools(projectId) {
  const d = lastDetail?.id === projectId ? lastDetail : null;
  const pending = d ? toolUpdatesPending(d) : [];
  if (pending.length < 2) return;
  if ([...toolBusy].some((k) => k.startsWith(`${projectId}:`))) return;
  for (const t of pending) toolBusy.add(`${projectId}:${t.key}`);
  if (d) paintTools(d);
  const failed = [];
  try {
    for (const t of pending) {
      try {
        const r = await api(`/api/projects/${projectId}/tools/${t.key}/update`, { method: "POST", body: {} });
        if (lastDetail?.id === projectId && r.tools) lastDetail.toolchain = r.tools;
      } catch (err) {
        failed.push(`${t.label}: ${err.message}`);
      }
      toolBusy.delete(`${projectId}:${t.key}`);
      if (lastDetail?.id === projectId) paintTools(lastDetail);
    }
  } finally {
    for (const t of pending) toolBusy.delete(`${projectId}:${t.key}`);
    if (location.hash === `#project/${projectId}`) await renderDetail(projectId);
    loadLatestTools(true);
    if (lastDetail?.id === projectId) paintTools(lastDetail);
  }
  if (failed.length) await sadboxAlert(`Some tools could not be updated:\n\n${failed.join("\n")}`, { title: "Some tools could not be updated" });
}

function optionalAppsSection(d) {
  const apps = d.optional_apps || [];
  const running = d.state === "running";
  return `<section class="tools-section">
    <h4 class="tools-h tools-h-apps">Optional apps</h4>
    <p class="hint tools-note">Installed inside this VM on top of the base image; <b>Update</b> installs the newest version the VM's Debian release has, and a Rebuild installs them again.</p>
    <div class="app-list">${apps.length ? apps.map((a) => {
      const busy = appBusy.get(d.id);
      const thisBusy = busy?.app === a.id;
      const anyBusy = !!busy;
      const label = escapeHtml(a.label);
      const disabled = running && !anyBusy
        ? ""
        : `disabled title="${running ? "Another app change is in progress" : "Start the VM to change apps"}"`;
      const doing = busy?.action === "update" ? "Updating…" : busy?.action === "remove" ? "Removing…" : "Installing… — this can take a few minutes";
      return `<div class="app-row">
        <div class="app-what"><div class="app-title"><b>${label}</b>
          <span class="hint">${escapeHtml(a.summary || "")}</span>${appInfo(a)}</div></div>
        <div class="app-state">${thisBusy
          ? `<span class="spinner"></span> <span class="hint">${doing}</span>`
          : a.installed
            ? `<span class="ok">installed</span>${a.version ? ` <span class="ver">${escapeHtml(a.version)}</span>` : ""}
               ${a.running === false ? ` <span class="warn" title="The daemon did not start. Restart the VM, or start it in the terminal.">daemon stopped</span>` : ""}
               <button class="mini" data-update-app="${d.id}" data-app="${a.id}" data-label="${label}" ${disabled}>Update</button>
               <button class="mini" data-remove-app="${d.id}" data-app="${a.id}" data-label="${label}" ${disabled}>Remove</button>`
            : `<span class="dim">not installed</span>
               <button class="mini" data-install-app="${d.id}" data-app="${a.id}" data-label="${label}" ${disabled}>Install</button>`}</div>
      </div>`;
    }).join("") : `<div class="empty">no optional apps in this build</div>`}</div>
  </section>`;
}

function toolsAndAppsHtml(d) {
  const running = d.state === "running";
  const detected = running
    ? (d.toolchain ? null : `<span class="hint">${d.partial ? "checking…" : "could not probe"}</span>`)
    : `<span class="hint">start the VM to detect</span>`;
  const refreshTitle = running ? "Re-probe this VM and check the latest releases" : "Start the VM to re-probe it";
  const pending = toolUpdatesPending(d);
  const anyBusy = [...toolBusy].some((k) => k.startsWith(`${d.id}:`));
  const updateAll = pending.length > 1
    ? `<button type="button" class="mini tone-connect" data-update-all="${d.id}"
        title="Update ${pending.length} tools one after another${anyBusy ? " (an update is already running)" : ""}"
        ${anyBusy ? "disabled" : ""}>Update all (${pending.length})</button>`
    : "";
  return `<div class="panel tools-panel">
    <div class="net-head"><h3>Tools & apps</h3><span class="hint">the agent toolchain and optional software</span>
      <span class="grow"></span>
      <button type="button" class="mini" data-refresh-tools="${d.id}" title="${refreshTitle}"
        ${running ? "" : "disabled"}>↻ Refresh</button>
    </div>
    <div id="tools-asks"></div>
    <section class="tools-section">
      <h4 class="tools-h tools-h-agent">Agent tools <span class="grow"></span>${updateAll}</h4>
      <p class="hint tools-note">Compared with their latest releases and updated in place here. If the update needs a host the proxy is not letting through, the approval appears above.</p>
      ${detected ?? agentToolsHtml(d)}
    </section>
    ${optionalAppsSection(d)}
  </div>`;
}

/** A long value that should stay on one line: ellipsised, with the full text
 *  in the same instant tooltip the backup count uses. `display` may be a
 *  shortened form of `full`. */
function truncHtml(display, full = display) {
  const shown = escapeHtml(display);
  const whole = escapeHtml(full);
  // title="" blocks the browser's native tooltip (and any title inherited from
  // an ancestor); the app's own .has-tip tooltip is the only one shown.
  return `<span class="trunc has-tip" title="" data-tip="${whole}"><span class="mono">${shown}</span></span>`;
}

/** The workdir's own repository: unknown while the VM is stopped, not there
 *  yet (offer to make one), or its branch, changes and remote. */
function gitRowsHtml(d, state) {
  if (d.git.repo === null) {
    return `<dt>Workdir repository</dt><dd class="dim">${state === "running"
      ? "reading…"
      : "start the VM to see whether its workdir is a repository"}</dd>`;
  }
  if (d.git.repo === false) {
    return `<dt>Workdir repository</dt><dd><span class="dim">not a git repository yet</span>
      <button class="mini tone-create" data-git-init="${d.id}"${state === "running" ? "" : ` disabled title="Start the VM to make its workdir a repository"`}>Make it a repository…</button>
      <br><span class="hint">git init on main; nothing is committed — review and commit in the Files tab. Repositories already cloned inside stay separate.</span></dd>`;
  }
  return `<dt>Work branch</dt><dd class="mono">${escapeHtml(d.branch || "—")}</dd>
    <dt>Uncommitted</dt><dd>${d.git.dirty == null ? `<span class="dim">reading…</span>` : `${d.git.dirty} file(s)`}</dd>
    <dt>Git remote</dt><dd>${d.git_remote
      ? `${truncHtml(d.git_remote)}${d.has_git_token ? " 🔑" : ""}`
      : `<span class="dim">none</span>`}
      <button class="mini ${d.git_remote ? "tone-change" : "tone-connect"}" data-git-remote="${d.id}" data-name="${escapeHtml(d.name)}"
        data-current="${escapeHtml(d.git_remote && !d.git_remote_has_credentials ? d.git_remote : "")}"
        data-credentials="${d.git_remote_has_credentials ? 1 : 0}"
        data-token="${d.has_git_token ? 1 : 0}" data-cloned="${d.source_path ? 0 : 1}"
        ${state === "running" ? "" : `disabled title="Start the VM to change its git remote"`}>${d.git_remote ? "Change" : "Connect a remote…"}</button></dd>`;
}

function checkpointRowHtml(c, projectId) {
  const title = c.label || checkpointTriggerLabel(c.trigger);
  const trigger = checkpointTriggerLabel(c.trigger);
  const pinned = Boolean(c.pinned);
  const file = escapeHtml(c.file);
  const titleAttr = escapeHtml(title);
  return `<div class="checkpoint-row${pinned ? " pinned" : ""}">
    <div class="checkpoint-main">
      <div class="checkpoint-title">${escapeHtml(title)}${pinned ? ` <span class="ck-pin">Pinned</span>` : ""}</div>
      <div class="checkpoint-meta">${escapeHtml(fmtWhen(c.at))} · ${escapeHtml(trigger)} · ${fmtBytes(c.bytes)}</div>
    </div>
    <div class="checkpoint-actions">
      <button type="button" class="mini tone-restore" data-checkpoint-restore="${file}" data-project="${projectId}" data-title="${titleAttr}" title="Write this checkpoint back into the VM's workdir">Restore</button>
      <button type="button" class="mini" data-checkpoint-label="${file}" data-project="${projectId}" data-title="${titleAttr}">Label</button>
      <button type="button" class="mini" data-checkpoint-pin="${file}" data-project="${projectId}" data-pinned="${pinned ? 1 : 0}">${pinned ? "Unpin" : "Pin"}</button>
      <button type="button" class="mini tone-danger" data-checkpoint-delete="${file}" data-project="${projectId}" data-title="${titleAttr}">Delete</button>
    </div>
  </div>`;
}

/** A visible timeline over the workdir copies: manual and automatic
 *  checkpoints with labels, triggers, pinning and restore actions. */
function checkpointsPanelHtml(d) {
  const list = Array.isArray(d.checkpoints) ? d.checkpoints : (d.backups || []);
  const canCreate = d.state !== "creating";
  const location = d.backup_dir ? `Saved under ${escapeHtml(d.backup_dir)}. ` : "";
  return `<div class="panel checkpoint-panel">
    <div class="checkpoint-head">
      <div>
        <h3>Checkpoint timeline</h3>
        <span class="hint">${location}Pinned checkpoints are never cleaned up automatically.</span>
      </div>
      <button type="button" class="mini tone-create" data-checkpoint-new="${d.id}" data-name="${escapeHtml(d.name)}"${canCreate ? "" : ` disabled title="The VM is still being created"`}>+ Checkpoint</button>
    </div>
    ${list.length
      ? `<div class="checkpoint-list">${list.map((c) => checkpointRowHtml(c, d.id)).join("")}</div>`
      : `<div class="empty">No checkpoints yet. One is saved automatically before rebuilds, destroys, stops, restores and periodically while the VM runs.</div>`}
  </div>`;
}

function sourceLabel(d) {
  if (d.source_path) return truncHtml(d.source_path_display || d.source_path, d.source_path);
  if (d.source_kind === "clone") return "git clone";
  if (d.source_kind === "workdir") return "workdir — origin attached";
  return "none — empty VM";
}

/** Connect a local folder to anything not created from one, once its workdir is
 *  a repository: a sync records the workdir through git, so before that there is
 *  nothing to write into a folder. */
function folderRowHtml(d, state) {
  if (d.source_path) return "";
  if (d.git.repo === false) {
    return `<dt>Local folder</dt><dd class="dim">make the workdir a repository first (above), then connect a folder to sync into</dd>`;
  }
  if (folderPending?.id === d.id) {
    return `<dt>Local folder</dt><dd><span class="spinner"></span> <span class="dim">${folderPending.label}</span></dd>`;
  }
  if (d.sync_path) {
    return `<dt>Local folder</dt><dd>${truncHtml(d.sync_path_display || d.sync_path, d.sync_path)}
      <button class="mini tone-change" data-link-folder="${d.id}" data-current="${escapeHtml(d.sync_path)}" title="Sync into a different folder">Change</button>
      <button class="mini tone-danger" data-unlink-folder="${d.id}">Disconnect</button></dd>`;
  }
  const stopped = d.empty && d.git.repo === null && state !== "running";
  return `<dt>Local folder</dt><dd><span class="dim">not connected</span>
    <button class="mini tone-connect" data-link-folder="${d.id}"${stopped
      ? ` disabled title="Start the VM to connect a folder"`
      : ` title="Pick a local folder (a git repository or any other folder) to sync this project's work into"`}>Connect a folder…</button></dd>`;
}

/** Repositories cloned into a workdir that is not one itself (an empty
 *  project's usual shape): each is its own project, pushed from the terminal. */
function workdirReposHtml(d) {
  if (d.git.repo !== false) return "";
  if (!d.git.repos.length) {
    return `<dt>Repositories</dt><dd class="dim">cloned in the terminal; the vault's tokens sign git in</dd>`;
  }
  const rows = d.git.repos.map((r) => {
    const remote = r.remote ? escapeHtml(r.remote.replace(/^https?:\/\//, "")) : `<span class="dim">no remote</span>`;
    return `<span class="mono">${escapeHtml(r.dir)}</span> <span class="dim">${escapeHtml(r.branch || "detached")} →</span> ${remote}`;
  }).join("<br>");
  return `<dt>Repositories</dt><dd>${rows}<br><span class="hint">each one commits and pushes from the terminal</span></dd>`;
}

function paintDetail(d) {
  const stats = $("#detail-stats") || $("#detail-body");
  $("#detail-name").textContent = d.name;
  $("#detail-name").title = d.name;
  const state = d.state;
  const creating = state === "creating";
  const r = d.resources;
  const conn = d.connection?.state ?? (d.unresponsive ? "disconnected" : state === "stopped" ? "stopped" : "unknown");
  const connDown = !creating && (conn === "reconnecting" || conn === "disconnected");
  const unresponsive = !creating && (d.unresponsive || conn === "disconnected");
  const connHtml = creating ? `<span style="color:var(--warn)">● working…</span> <span class="hint">a create or rebuild is running</span>`
    : conn === "connected" ? `<span class="ok">● connected</span>`
    : conn === "reconnecting" ? `<span style="color:var(--warn)">● reconnecting…</span>`
    : conn === "disconnected" ? `<span style="color:var(--bad)">● disconnected</span> <span class="hint">retrying automatically</span>`
    : conn === "stopped" ? `<span class="dim">—</span>`
    : `<span class="dim">checking…</span>`;
  const termUnknown = d.unresponsive || connDown || d.tmux.clients == null;
  const term = termUnknown
    ? `<span class="dim">unknown</span>`
    : d.tmux.clients > 0
      ? `<span class="ok">● ${d.tmux.clients} attached</span>`
      : `<span class="dim">none attached</span>`;

  setHtml($("#detail-actions"), `
    ${openButtonsHtml(d.id, d.name, state)}
    ${notificationControl(d)}
    ${syncControl(d)}
    ${powerControl(d)}
    ${manageControl(d)}`);

  setHtml(stats, `
    <div class="detail-grid">
      <div class="panel stat">
        <h3>Status</h3>
        <dl>
          <dt>State</dt><dd><span class="dot ${unresponsive ? "error" : state}"></span>${state}${creating
            ? ` <span class="hint">— a create or rebuild is running; wait for it to finish</span>`
            : unresponsive
              ? ` <span style="color:var(--bad)">· not responding</span> <span class="hint">reconnecting automatically — files are kept if a restart is needed</span>` : ""}</dd>
          <dt>Connection</dt><dd>${connHtml}</dd>
          <dt>Network</dt><dd>${d.net_cutoff
            ? `<span style="color:var(--bad)">internet off</span> <span class="hint">every request refused</span>`
            : d.live?.isolated
            ? `<span class="ok">isolated</span> <span class="hint">no network — proxy only</span>`
            : d.live?.network
              ? `<span style="color:var(--warn)">not isolated</span> <span class="hint">${escapeHtml(d.live.address || d.live.network)} · direct internet — Rebuild to isolate</span>`
              : "—"}</dd>
          <dt>Uptime</dt><dd>${fmtDur(r.uptimeSec)}</dd>
          <dt>Active terminal</dt><dd>${term}</dd>
          <dt>tmux</dt><dd>${termUnknown ? `<span class="dim">unknown</span>` : `${d.tmux.sessions ?? 0} session · ${d.tmux.windows ?? 0} window(s)`}</dd>
        </dl>
      </div>

      <div class="panel stat">
        <h3>Folder & git</h3>
        <dl>
          <dt>Source</dt><dd class="mono">${sourceLabel(d)}</dd>
          ${gitRowsHtml(d, state)}
          ${folderRowHtml(d, state)}
          <dt>Workdir (in VM)</dt><dd class="mono">${escapeHtml(d.workdir)}</dd>
          ${workdirReposHtml(d)}
        </dl>
      </div>
      ${baseImageHtml(d)}
    </div>
    ${d.error ? `<div class="panel" style="color:var(--bad)">${escapeHtml(d.error)}</div>` : ""}`);
  const checkpoints = $("#detail-checkpoints");
  if (checkpoints) setHtml(checkpoints, checkpointsPanelHtml(d));
  paintTools(d);
  refreshTruncTips(stats);
  paintResourceGraph(lastResource);
  if (d.state !== "running" || !d.toolchain || d.toolchain.some((t) => !t.version)) warmBaseToolchain();
}

// ---- agent sessions: a compact strip, with the full list in a dialog ----
const sessionsDlg = $("#sessions-dialog");
let sessionsState = { id: null, name: "", data: null };
const shortGuestCwd = (s) => String(s || "").replace(/^\/home\/agent\/?/, "~/");

function sessionsListHtml(id, data) {
  const name = data.projectName || sessionsState.name || id;
  const sessions = data.sessions || [];
  if (!sessions.length) {
    return `<div class="empty">No conversations yet — run <code>claude</code>, <code>omp</code> or <code>opencode</code> in the Terminal. A Rebuild keeps them.</div>`;
  }
  return `<div class="app-list">${sessions.map((s) => `
    <div class="app-row">
      <div class="app-what">
        <b title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</b>
        <span class="tbadge">${escapeHtml(TOOL_NAMES[s.tool] || s.tool)}</span>
        <div class="hint">${escapeHtml(shortGuestCwd(s.cwd))} · last used ${escapeHtml(agentWhen(s.updatedAt))}</div>
      </div>
      <div class="app-state">
        <button type="button" class="mini" data-session-open="${escapeHtml(sessionHref(id, name, s.tool, s.id))}"
          data-tip="Open a terminal and resume this conversation; the VM starts first if it is stopped">Open ↗</button>
        <button type="button" class="mini danger" data-session-delete data-session-tool="${escapeHtml(s.tool)}"
          data-session-id="${escapeHtml(s.id)}" data-tip="Delete this conversation from this project's history store">Delete</button>
      </div>
    </div>`).join("")}</div>`;
}

function renderSessionsStrip(id, data) {
  const el = $("#detail-sessions");
  if (!el) return;
  const sessions = data.sessions || [];
  const latest = sessions[0]?.updatedAt;
  el.innerHTML = `<div class="panel sessions-strip">
    <h3>Agent sessions</h3>
    <span class="hint" title="${sessions.length ? `Last used ${escapeHtml(agentWhen(latest))}` : ""}">${sessions.length
      ? `${sessions.length} conversation${sessions.length === 1 ? "" : "s"} · last used ${escapeHtml(agentWhen(latest))}`
      : "none yet — run claude, omp or opencode in the Terminal"}</span>
    <span class="grow"></span>
    <button type="button" class="mini" data-sessions-open ${sessions.length ? "" : "disabled"}
      title="${sessions.length ? "Show every conversation in this project's history" : "No conversations yet"}">Agent Sessions (${sessions.length})</button>
  </div>`;
  el.onclick = (e) => { if (e.target.closest("[data-sessions-open]")) showSessions(id); };
}

function renderSessionsModal(id, data) {
  const name = data.projectName || sessionsState.name || id;
  $("#sessions-title").textContent = `Agent sessions — ${name}`;
  $("#sessions-hint").textContent = data.legacy
    ? "This store is from before history was keyed by project id. It moves to this project's id on its next Rebuild or Destroy."
    : "Conversations in this project's history. Open starts the VM if it is stopped, then resumes one in a terminal.";
  $("#sessions-list").innerHTML = sessionsListHtml(id, data);
}

async function loadSessions(id) {
  const el = $("#detail-sessions");
  if (el && sessionsState.id !== id) {
    el.innerHTML = `<div class="panel sessions-strip"><h3>Agent sessions</h3>
      <span class="hint">reading this project's history…</span></div>`;
  }
  if (sessionsDlg.open && sessionsState.id === id) $("#sessions-list").innerHTML = `<div class="empty">Reading the store…</div>`;
  let data;
  try {
    data = await api(`/api/projects/${id}/sessions`);
  } catch (e) {
    const msg = escapeHtml(e.message);
    if (location.hash === `#project/${id}` && el) {
      el.innerHTML = `<div class="panel sessions-strip"><h3>Agent sessions</h3>
        <span class="hint" style="color:var(--bad)">${msg}</span></div>`;
    }
    if (sessionsDlg.open && sessionsState.id === id) $("#sessions-list").innerHTML = `<div class="empty">${msg}</div>`;
    return;
  }
  if (location.hash !== `#project/${id}`) return; // the page moved on meanwhile
  sessionsState = { id, name: data.projectName || (lastDetail?.id === id ? lastDetail.name : id), data };
  renderSessionsStrip(id, data);
  if (sessionsDlg.open) renderSessionsModal(id, data);
}

async function openSessions(id) { await loadSessions(id); }

async function showSessions(id) {
  if (!sessionsDlg) return;
  if (sessionsState.id !== id) sessionsState = { id, name: "", data: null };
  $("#sessions-status").textContent = "";
  if (!sessionsDlg.open) sessionsDlg.showModal();
  if (sessionsState.data) renderSessionsModal(id, sessionsState.data);
  else {
    $("#sessions-title").textContent = "Agent sessions";
    $("#sessions-hint").textContent = "Reading this project's history…";
    $("#sessions-list").innerHTML = `<div class="empty">Reading the store…</div>`;
  }
  await loadSessions(id);
}

$("#sessions-close").onclick = () => sessionsDlg.close();
$("#sessions-refresh").onclick = () => { if (sessionsState.id) loadSessions(sessionsState.id); };
async function deleteAgentSessionRow(btn) {
  const projectId = sessionsState.id;
  const tool = btn.dataset.sessionTool, sessionId = btn.dataset.sessionId;
  if (!projectId || !tool || !sessionId) return;
  const label = TOOL_NAMES[tool] || tool;
  if (!(await sadboxConfirm(`Delete this ${label} conversation?\n\nIts transcript is removed from this project's history store. If it is open in the VM, stop that agent first. This cannot be undone.`, {
    title: "Delete conversation", confirmText: "Delete", danger: true,
  }))) return;
  const status = $("#sessions-status");
  btn.disabled = true;
  btn.textContent = "Deleting…";
  status.textContent = "";
  status.style.color = "";
  try {
    await api(`/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(tool)}/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    status.textContent = "Deleted.";
    status.style.color = "var(--ok)";
    await loadSessions(projectId);
  } catch (e) {
    status.textContent = e.message;
    status.style.color = "var(--bad)";
    btn.disabled = false;
    btn.textContent = "Delete";
  }
}

$("#sessions-list").addEventListener("click", (e) => {
  const del = e.target.closest("[data-session-delete]");
  if (del) { deleteAgentSessionRow(del); return; }
  const b = e.target.closest("[data-session-open]");
  if (!b) return;
  const href = b.dataset.sessionOpen;
  sessionsDlg.close();
  // A real button, but still a user-gesture popup: if the browser blocks the
  // new tab, follow it in this one rather than doing nothing.
  const tab = window.open(href, "_blank");
  if (tab) { try { tab.opener = null; } catch {} }
  else location.href = href;
});

// ---- access: named routes, port forwards and project links in one card ----
let connTab = "routes";
function showConnTab(key) {
  connTab = key;
  const el = $("#detail-conn");
  if (!el) return;
  el.querySelectorAll("[data-conn-tab]").forEach((b) => b.classList.toggle("on", b.dataset.connTab === key));
  el.querySelectorAll("[data-conn-pane]").forEach((p) => { p.hidden = p.dataset.connPane !== key; });
}
function setConnCount(key, n) {
  const el = $(`#conn-count-${key}`);
  if (el) el.textContent = n ? String(n) : "";
}
async function openConnections(id) {
  const el = $("#detail-conn");
  if (!el) return;
  const tab = (key, label) => `<button type="button" class="net-tab seg-tab${connTab === key ? " on" : ""}" data-conn-tab="${key}">${label}<span class="net-count" id="conn-count-${key}"></span></button>`;
  el.innerHTML = `
    <div class="panel net-panel">
      <div class="net-head"><h3>Access</h3><span class="hint">into this VM, or out to another project</span>
        <span class="grow"></span>
        <button type="button" class="mini" data-secrets="${id}" title="Vault items this project may use; the VM only holds placeholders">${ICON.secrets}Vault…</button>
      </div>
      <div class="net-tabs seg-tabs" role="tablist">
        ${tab("routes", "Named routes")}${tab("ports", "Port forwards")}${tab("links", "Links")}
      </div>
      <div class="conn-pane" data-conn-pane="routes"${connTab === "routes" ? "" : " hidden"}>
        <div id="conn-routes"></div>
      </div>
      <div class="conn-pane" data-conn-pane="ports"${connTab === "ports" ? "" : " hidden"}>
        <div id="conn-ports"></div>
      </div>
      <div class="conn-pane" data-conn-pane="links"${connTab === "links" ? "" : " hidden"}>
        <div id="conn-links"></div>
      </div>
    </div>`;
  el.querySelectorAll("[data-conn-tab]").forEach((b) => { b.onclick = () => showConnTab(b.dataset.connTab); });
  openRoutes(id, $("#conn-routes"));
  openPorts(id, $("#conn-ports"));
  openLinks(id, $("#conn-links"));
}

// ---- named routes panel (<name>.<domain> → VM port) ----
async function openRoutes(id, el = $("#conn-routes")) {
  if (!el) return;
  el.innerHTML = `
    <div class="net-section">
      <div class="net-subhead">Open an app at its own hostname <span class="hint">a name on the wildcard domain, through Caddy — the app runs at /</span></div>
      <div id="route-list"></div>
      <form id="route-add" class="net-form">
        <input name="name" placeholder="name (e.g. sample)" pattern="[a-z0-9][a-z0-9-]*" title="a-z, 0-9 and hyphens" required>
        <span class="hint">→</span>
        <input name="guestPort" type="number" min="1" max="65535" placeholder="VM port (e.g. 3000)" required>
        <label class="hint" title="HTTP without a sadbox sign-in pass: anyone who can reach the hostname. For an API called from another app, not for a UI you want protected."><input name="open" type="checkbox"> open to anyone</label>
        <button type="submit">Add route</button>
      </form>
      <div class="hint">Vite dev servers accept these names automatically — restart one that was already running (from a new shell).</div>
    </div>`;
  el.addEventListener("click", async (e) => {
    const acc = e.target.closest("[data-route-access]");
    if (acc) {
      const open = acc.dataset.routeAccess === "open";
      if (open && !(await sadboxConfirm("Open this route to anyone who can reach the hostname, without signing in?", {
        title: "Open route to anyone", confirmText: "Open", danger: true,
      }))) return;
      try { await api(`/api/projects/${id}/routes/${acc.dataset.routeId}`, { method: "PATCH", body: { access: acc.dataset.routeAccess } }); }
      catch (err) { await sadboxAlert(err.message); }
      renderRoutes(id);
      return;
    }
    const del = e.target.closest("[data-del-route]");
    if (!del) return;
    try { await api(`/api/projects/${id}/routes/${del.dataset.delRoute}`, { method: "DELETE" }); } catch {}
    renderRoutes(id);
  });
  el.querySelector("#route-add").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await api(`/api/projects/${id}/routes`, {
        method: "POST",
        body: { name: String(f.get("name")), guestPort: Number(f.get("guestPort")), access: f.get("open") ? "open" : "signin" },
      });
      e.target.reset(); renderRoutes(id);
    } catch (err) { await sadboxAlert(err.message); }
  });
  renderRoutes(id);
}

async function renderRoutes(id) {
  const el = $("#route-list");
  if (!el) return;
  let data;
  try { data = await api(`/api/projects/${id}/routes`); }
  catch (e) { el.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return; }
  setConnCount("routes", data.routes.length);
  if (!data.domain) {
    el.innerHTML = `<div class="empty">named routes are off — set <span class="mono">SADBOX_ROUTE_DOMAIN</span> and point <span class="mono">*.&lt;domain&gt;</span> at the routes port</div>`;
    return;
  }
  if (!data.routes.length) { el.innerHTML = `<div class="empty">no named routes</div>`; return; }
  el.innerHTML = data.routes.map((r) => {
    const host = `${r.name}.${data.domain}`;
    // a sign-in route is opened through the UI, which hands the browser its pass
    const url = r.access === "open" ? `${location.protocol}//${host}` : `/routes/${r.id}/open`;
    const other = r.access === "open" ? "signin" : "open";
    return `<div class="rule">
      <span class="ract ${r.active ? "allow" : "block"}">${r.active ? "up" : "down"}</span>
      <span class="rspec"><a href="${url}" target="_blank" rel="noopener">${escapeHtml(host)}</a> → VM port ${r.guest_port}${
        r.active ? "" : ` <span class="hint">its socket was in use at startup</span>`}</span>
      <button class="link-del" data-route-id="${r.id}" data-route-access="${other}" title="${r.access === "open"
        ? "Open to anyone who reaches the hostname. Click to require sign-in."
        : "HTTP, for a browser signed in to sadbox only. Click to open it to anyone."}">${r.access === "open" ? "🔓 anyone" : "🔒 sign-in"}</button>
      <button class="link-del" data-del-route="${r.id}" title="remove">✕</button>
    </div>`;
  }).join("");
}

// ---- port forwards panel (host port → VM port) ----
async function openPorts(id, el = $("#conn-ports")) {
  if (!el) return;
  el.innerHTML = `
    <div class="net-section">
      <div class="net-subhead">Open an app running in the VM <span class="hint">any app listening on that port in the VM, on localhost or 0.0.0.0</span></div>
      <div id="port-list"></div>
      <form id="port-add" class="net-form">
        <input name="guestPort" type="number" min="1" max="65535" placeholder="VM port (e.g. 8000)" required>
        <span class="hint">→</span>
        <input name="hostPort" type="number" min="1024" max="65535" placeholder="port on this host" required>
        <label class="hint" title="Raw TCP that anyone who reaches this machine can use: for databases and other non-HTTP servers, or an API called from another forward's browser code. Otherwise the port is HTTP for a browser signed in to sadbox only."><input name="open" type="checkbox"> open to anyone</label>
        <button type="submit">Forward</button>
      </form>
    </div>`;
  el.addEventListener("click", async (e) => {
    const acc = e.target.closest("[data-port-access]");
    if (acc) {
      const open = acc.dataset.portAccess === "open";
      if (open && !(await sadboxConfirm("Open this port to anyone who can reach this machine, without signing in?", {
        title: "Open port to anyone", confirmText: "Open", danger: true,
      }))) return;
      try { await api(`/api/projects/${id}/forwards/${acc.dataset.portId}`, { method: "PATCH", body: { access: acc.dataset.portAccess } }); }
      catch (err) { await sadboxAlert(err.message); }
      renderPorts(id);
      return;
    }
    const del = e.target.closest("[data-del-port]");
    if (!del) return;
    try { await api(`/api/projects/${id}/forwards/${del.dataset.delPort}`, { method: "DELETE" }); } catch {}
    renderPorts(id);
  });
  el.querySelector("#port-add").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await api(`/api/projects/${id}/forwards`, {
        method: "POST",
        body: { guestPort: Number(f.get("guestPort")), hostPort: Number(f.get("hostPort")), access: f.get("open") ? "open" : "signin" },
      });
      e.target.reset(); renderPorts(id);
    } catch (err) { await sadboxAlert(err.message); }
  });
  renderPorts(id);
}

async function renderPorts(id) {
  const el = $("#port-list");
  if (!el) return;
  let data;
  try { data = await api(`/api/projects/${id}/forwards`); }
  catch (e) { el.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return; }
  setConnCount("ports", data.forwards.length);
  if (!data.forwards.length) { el.innerHTML = `<div class="empty">no ports forwarded</div>`; return; }
  el.innerHTML = data.forwards.map((f) => {
    // both kinds open through the UI: it hands a sign-in forward its pass, and
    // it knows the scheme the forward is reached on (SADBOX_FORWARD_SCHEME)
    const url = `/forwards/${f.id}/open`;
    const other = f.access === "open" ? "signin" : "open";
    return `<div class="rule">
      <span class="ract ${f.active ? "allow" : "block"}">${f.active ? "up" : "down"}</span>
      <span class="rspec"><a href="${url}" target="_blank" rel="noopener">${escapeHtml(location.hostname)}:${f.host_port}</a> → VM port ${f.guest_port}${
        f.active ? "" : ` <span class="hint">host port was in use at startup</span>`}</span>
      <button class="link-del" data-port-id="${f.id}" data-port-access="${other}" title="${f.access === "open"
        ? "Open to anyone who reaches this machine (raw TCP). Click to require sign-in."
        : "HTTP, for a browser signed in to sadbox only. Click to open it to anyone."}">${f.access === "open" ? "🔓 anyone" : "🔒 sign-in"}</button>
      <button class="link-del" data-del-port="${f.id}" title="remove">✕</button>
    </div>`;
  }).join("");
}

// ---- links panel (this VM may reach one port of another project's VM) ----
async function openLinks(id, el = $("#conn-links")) {
  if (!el) return;
  el.innerHTML = `
    <div class="net-section">
      <div class="net-subhead">This project can reach <span class="hint">from inside this VM, at the address shown — over HTTP(S), one port each; every other port and project stays closed</span></div>
      <div id="link-out"></div>
      <form id="link-add" class="net-form">
        <select name="to" required><option value="">project…</option></select>
        <input name="port" type="number" min="1" max="65535" placeholder="its port (e.g. 3000)" required>
        <button type="submit">Allow</button>
      </form>
    </div>
    <div class="net-section">
      <div class="net-subhead">Can be reached from <span class="hint">links other projects have to this one; this VM gets no access back</span></div>
      <div id="link-in"></div>
    </div>`;
  el.addEventListener("click", async (e) => {
    const del = e.target.closest("[data-del-link]");
    if (!del) return;
    try { await api(`/api/projects/${id}/links/${del.dataset.delLink}`, { method: "DELETE" }); } catch {}
    renderLinks(id);
  });
  el.querySelector("#link-add").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await api(`/api/projects/${id}/links`, { method: "POST", body: { to: f.get("to"), port: Number(f.get("port")) } });
      e.target.reset(); renderLinks(id);
    } catch (err) { await sadboxAlert(err.message); }
  });
  try {
    const others = (await api("/api/projects")).filter((p) => p.id !== id);
    el.querySelector("select[name=to]").innerHTML = others.length
      ? `<option value="">project…</option>` + others.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")
      : `<option value="">no other projects</option>`;
  } catch {}
  renderLinks(id);
}

async function renderLinks(id) {
  const out = $("#link-out"), inc = $("#link-in");
  if (!out || !inc) return;
  let data;
  try { data = await api(`/api/projects/${id}/links`); }
  catch (e) { out.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return; }
  setConnCount("links", data.outgoing.length + data.incoming.length);
  out.innerHTML = data.outgoing.length ? data.outgoing.map((l) => `<div class="rule">
      <span class="ract allow">reach</span>
      <span class="rspec"><code class="link-addr">http://${escapeHtml(l.host)}</code> → <a href="#project/${l.project}">${escapeHtml(l.name)}</a> port ${l.port}</span>
      <button class="link-del" data-del-link="${l.id}" title="remove">✕</button>
    </div>`).join("") : `<div class="empty">no links — this VM cannot reach any other project</div>`;
  inc.innerHTML = data.incoming.length ? data.incoming.map((l) => `<div class="rule">
      <span class="ract allow">from</span>
      <span class="rspec"><a href="#project/${l.project}">${escapeHtml(l.name)}</a> → this VM's port ${l.port}</span>
      <button class="link-del" data-del-link="${l.id}" title="remove">✕</button>
    </div>`).join("") : `<div class="empty">no project can reach this one</div>`;
}

// ---- network activity panel (per-project egress proxy) ----
let netES = null;
let netRetry = null;
let netId = null;
let netFilterTimer = null;
let netModel = { requests: [], pending: [], rules: [], headerRules: [], cutoff: false, isolated: null, older: [], noOlder: false, summary: null,
  ws: { available: false, until: null, sockets: [] } };
let wsTimer = null;
const DUR_OPTS = [["once", "once"], ["1m", "1 min"], ["5m", "5 min"], ["30m", "30 min"], ["60m", "60 min"], ["forever", "forever"]];

function openNet(id) {
  const previous = netId;
  closeNet();
  if (previous !== id) netUi.filter = "";
  netId = id;
  netModel = { requests: [], pending: [], rules: [], headerRules: [], cutoff: false, isolated: null, older: [], noOlder: false, summary: null,
    ws: { available: false, until: null, sockets: [] } };
  const el = $("#detail-net");
  if (!el) return;
  el.innerHTML = netShellHtml();
  bindNetHandlers(el);
  renderPending(); renderLog(); renderRules(); renderHeaders(); renderCutoff(); renderWs();
  connectNetStream(id);
  refreshWs().catch(() => {});
  if (wsTimer) clearInterval(wsTimer);
  wsTimer = setInterval(() => { refreshWs().catch(() => {}); }, 5000);
  // vault items available as header values
  refreshVault().catch(() => {}).then(() => { if (netId === id) syncHeaderForm(); });
}

// show/hide the header-form value vs. secret picker based on op + source + scope
function syncHeaderForm() {
  const form = $("#net-header-add");
  if (!form) return;
  const isSet = form.op.value === "set";
  const response = form.direction.value === "response";
  const secretOpt = form.valueSource.querySelector('option[value="secret"]');
  if (secretOpt) secretOpt.disabled = response;
  if (response && form.valueSource.value === "secret") form.valueSource.value = "literal";
  const useSecret = form.valueSource.value === "secret";
  form.valueSource.hidden = !isSet;
  form.value.hidden = !isSet || useSecret;
  form.valueSecretId.hidden = !isSet || !useSecret;
  if (isSet && useSecret) form.valueSecretId.innerHTML = headerSecretOptions(form.scope.value);
}

// a project rule can use the items this project may use; a global rule any
// item (it fills the header only in projects that may use it)
function headerSecretOptions(scope) {
  const items = (vaultCache || []).filter((s) => scope !== "project" || s.projectIds.includes(netId));
  const opts = items.map((s) => `<option value="${s.id}">${escapeHtml(s.name)} · ${s.kind}</option>`).join("");
  return `<option value="">— pick a vault item —</option>${opts}`;
}

function closeNet() {
  if (netES) { try { netES.close(); } catch {} netES = null; }
  if (netRetry) { clearTimeout(netRetry); netRetry = null; }
  if (netFilterTimer) { clearTimeout(netFilterTimer); netFilterTimer = null; }
  if (wsTimer) { clearInterval(wsTimer); wsTimer = null; }
  netId = null;
}

function connectNetStream(id) {
  if (netRetry) { clearTimeout(netRetry); netRetry = null; }
  const es = new EventSource(`/api/projects/${id}/net/stream`);
  netES = es;
  setNetStatus("connecting…", "");
  es.onopen = () => {
    if (netId !== id) return;
    if (netRetry) { clearTimeout(netRetry); netRetry = null; }
    setNetStatus("● live", "on");
  };
  // A restarted supervisor can leave the browser's EventSource closed for
  // good. Re-dial it ourselves: the new stream's first event is a snapshot,
  // which refreshes activity, rules, headers and the cutoff state together.
  es.onerror = () => {
    if (netId !== id) return;
    setNetStatus("reconnecting…", "off");
    if (netRetry) return;
    netRetry = setTimeout(() => {
      netRetry = null;
      if (netId !== id) return;
      try { es.close(); } catch {}
      connectNetStream(id);
    }, 4_000);
  };
  es.onmessage = (e) => {
    if (netId !== id) return;
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type === "snapshot") {
      netModel.requests = ev.requests || [];
      netModel.pending = ev.pending || [];
      netModel.rules = ev.rules || [];
      netModel.headerRules = ev.headerRules || [];
      netModel.cutoff = !!ev.cutoff;
      if (ev.ws) netModel.ws = { ...netModel.ws, ...ev.ws };
      renderPending(); renderLog(); renderRules(); renderHeaders(); renderCutoff(); renderWs();
    } else if (ev.type === "request") {
      netModel.requests.push(ev.entry);
      if (netModel.requests.length > 500) netModel.requests.shift();
      summaryStale();
      renderLog();
    } else if (ev.type === "request-end") {
      const e = netModel.requests.find((r) => r.id === ev.id);
      if (e) {
        e.reqBytes = ev.reqBytes; e.respBytes = ev.respBytes; e.durationMs = ev.durationMs;
        if (ev.error) e.error = ev.error;
        renderLog();
      }
    } else if (ev.type === "ws") {
      netModel.ws.until = ev.until;
      renderWs(); refreshWs().catch(() => {});
    } else if (ev.type === "pending") {
      if (!netModel.pending.some((p) => p.id === ev.pending.id)) netModel.pending.push(ev.pending);
      renderPending();
      setNavBadge(id, netModel.pending.length); // no list re-fetch per approval
    } else if (ev.type === "pending-resolved") {
      netModel.pending = netModel.pending.filter((p) => p.id !== ev.id);
      renderPending();
      setNavBadge(id, netModel.pending.length);
      reloadNetRules(); // a timed/forever answer may have created a rule
    } else if (ev.type === "cutoff") {
      netModel.cutoff = ev.on; renderCutoff(); // switched here, in another tab, or over the API
    }
  };
}

function setNetStatus(text, cls) {
  const s = $("#net-status");
  if (s) { s.textContent = text; s.className = "net-live " + cls; }
}

async function reloadNetRules() {
  if (!netId) return;
  try {
    const [rules, headers] = await Promise.all([
      api(`/api/projects/${netId}/net/rules`),
      api(`/api/projects/${netId}/net/headers`),
    ]);
    netModel.rules = rules; netModel.headerRules = headers;
    renderRules(); renderHeaders(); renderLog(); // log's "allowed" markers derive from rules
  } catch {}
}

// UI state for the Network panel, remembered per browser (a convenience only)
const NET_UI_KEY = "sadbox.net.ui";
let netUi = { tab: "activity", mode: "hosts", range: "recent", filter: "", blockedOnly: false, showExpired: false };
try { Object.assign(netUi, JSON.parse(localStorage.getItem(NET_UI_KEY) || "{}"), { filter: "" }); } catch {}
const saveNetUi = () => { try { localStorage.setItem(NET_UI_KEY, JSON.stringify({ ...netUi, filter: undefined })); } catch {} };

function netShellHtml() {
  const tab = (id, label) => `<button type="button" class="net-tab seg-tab${netUi.tab === id ? " on" : ""}" data-net-tab="${id}">${label}<span class="net-count" id="net-count-${id}"></span></button>`;
  return `
  <div class="panel net-panel net-main">
    <div class="net-head">
      <h3>Network</h3>
      <span id="net-status" class="net-live">connecting…</span>
      <span class="grow"></span>
      <label class="net-switch" id="net-switch" title="Cut this VM off from every network, or let it out again (rules apply)">
        <input type="checkbox" id="net-online" checked>
        <span class="track"><span class="knob"></span></span>
        <span id="net-online-label">Internet on</span>
      </label>
      <a class="net-ca" href="/api/net/ca" download title="Trust this CA to inspect traffic outside a VM">Download CA</a>
    </div>
    <div id="net-cutoff-banner" class="net-banner" hidden>
      <b>Internet is off.</b> Every request from this VM is refused — rules, approvals and secrets are not consulted.
    </div>
    <div id="net-isolation-note" class="net-banner warn" hidden>
      This VM still has a direct network route (created before isolation), so the switch can't stop all of its
      traffic. <b>Rebuild</b> it to put it behind the proxy.
    </div>
    <div id="net-ws" class="net-ws"></div>
    <div id="net-pending"></div>
    <div class="net-tabs seg-tabs" role="tablist">
      ${tab("activity", "Activity")}${tab("rules", "Rules")}${tab("headers", "Header rules")}
    </div>

    <div class="net-pane" data-pane="activity"${netUi.tab === "activity" ? "" : " hidden"}>
      <div class="net-tools">
        <div class="seg" role="group">
          <button type="button" data-net-mode="hosts" class="${netUi.mode === "hosts" ? "on" : ""}">By host</button>
          <button type="button" data-net-mode="requests" class="${netUi.mode === "requests" ? "on" : ""}">All requests</button>
        </div>
        <select id="net-range" title="By host over the live window, or over the stored log"${netUi.mode === "hosts" ? "" : " hidden"}>
          <option value="recent"${netUi.range === "recent" ? " selected" : ""}>recent</option>
          <option value="24h"${netUi.range === "24h" ? " selected" : ""}>last 24 hours</option>
          <option value="7d"${netUi.range === "7d" ? " selected" : ""}>last 7 days</option>
        </select>
        <input id="net-filter" type="search" placeholder="filter host or path" value="${escapeHtml(netUi.filter)}">
        <label class="net-chk"><input type="checkbox" id="net-blocked-only"${netUi.blockedOnly ? " checked" : ""}> blocked only</label>
        <span class="grow"></span>
        <span id="net-activity-note" class="hint"></span>
      </div>
      <div class="net-log-wrap"><table class="net-log" id="net-activity"></table></div>
      <button type="button" class="link-add" id="net-older" hidden>load older requests</button>
    </div>

    <div class="net-pane" data-pane="rules"${netUi.tab === "rules" ? "" : " hidden"}>
      <form id="net-rule-add" class="net-form">
        <select name="action"><option value="allow">allow</option><option value="block">block</option></select>
        <select name="protocol" title="what this rule authorises">
          <option value="http">http</option><option value="ws">WebSockets</option><option value="any">both</option>
        </select>
        <input name="host" placeholder="host — api.github.com, *.github.com, *" required>
        <input name="path" placeholder="path glob (optional)">
        <select name="scope"><option value="project">this project</option><option value="global">all projects</option></select>
        <select name="expiresIn" title="a WebSocket allow must expire">
          <option value="">permanent</option><option value="5">5 min</option><option value="30">30 min</option><option value="60">60 min</option>
        </select>
        <button class="primary" type="submit">Add rule</button>
      </form>
      <p class="hint net-howto">Block wins over allow. A host no rule covers waits for your approval.</p>
      <div id="net-rules"></div>
    </div>

    <div class="net-pane" data-pane="headers"${netUi.tab === "headers" ? "" : " hidden"}>
      <form id="net-header-add" class="net-form">
        <select name="direction"><option value="request">request</option><option value="response">response</option></select>
        <select name="op"><option value="set">set</option><option value="remove">remove</option></select>
        <input name="host" placeholder="host" required>
        <input name="header" placeholder="Header-Name (e.g. Authorization)" required>
        <select name="valueSource"><option value="literal">value</option><option value="secret">from secret</option></select>
        <input name="value" placeholder="value">
        <select name="valueSecretId" hidden></select>
        <select name="scope"><option value="project">this project</option><option value="global">all projects</option></select>
        <button class="primary" type="submit">Add</button>
      </form>
      <p class="hint net-howto">Set or remove a header on requests to (or responses from) a host. To give a VM a token
        without it ever seeing the value, prefer a <a href="#secrets">secret delivered via the proxy</a>.</p>
      <div id="net-headers"></div>
    </div>
  </div>`;
}

// ---- outbound WebSockets (per-project grant + open sockets) ----
function renderWs() {
  const el = $("#net-ws");
  if (!el) return;
  const ws = netModel.ws || {};
  if (!ws.available) {
    el.innerHTML = `<span class="hint">Outbound WebSockets are not enabled on this host. Enable them in
      <a href="#settings">Settings → Features</a>; a project still needs its own grant and a WebSocket rule
      per host.</span>`;
    return;
  }
  const until = ws.until && ws.until > Date.now() ? ws.until : null;
  const open = (ws.sockets || []).length;
  const state = until ? `on until ${fmtClock(until)}${open ? ` · ${open} open` : ""}` : "off";
  const buttons = until
    ? `<button type="button" class="mini" data-ws-min="15" title="Extend for 15 minutes">+15m</button>
       <button type="button" class="mini" data-ws-min="30" title="Extend for 30 minutes">+30m</button>
       <button type="button" class="mini" data-ws-min="60" title="Extend for 60 minutes">+60m</button>
       <button type="button" class="danger mini" data-ws-off title="Turn WebSockets off and close every socket">Stop now</button>`
    : `<button type="button" class="mini" data-ws-min="15" title="Allow outbound WebSockets for 15 minutes">15m</button>
       <button type="button" class="mini" data-ws-min="30" title="Allow outbound WebSockets for 30 minutes">30m</button>
       <button type="button" class="mini" data-ws-min="60" title="Allow outbound WebSockets for 60 minutes">60m</button>`;
  const list = (ws.sockets || []).length
    ? `<div class="net-ws-list">${ws.sockets.map((h) => `<div class="net-ws-row">
        <span class="host">${escapeHtml(h.host)}</span><span class="path">${escapeHtml(h.path)}</span>
        <span class="hint">${fmtBytes((h.bytesIn || 0) + (h.bytesOut || 0))}</span>
        <button type="button" class="link-del" data-ws-kill="${h.id}" title="close this socket">✕</button>
      </div>`).join("")}</div>`
    : "";
  el.innerHTML = `<b>Outbound WebSockets</b> <span class="hint">${state}</span> ${buttons}
    <div class="hint">Each socket needs its own <b>ws</b> rule; the handshake is checked, the frames are not.</div>${list}`;
}

async function refreshWs() {
  if (!netId) return;
  try {
    const r = await api(`/api/projects/${netId}/ws`);
    if (netId) { netModel.ws = { available: r.available, until: r.until, sockets: r.sockets || [] }; renderWs(); }
  } catch {}
}

async function setWsGrant(minutes) {
  try {
    const r = await api(`/api/projects/${netId}/network`, { method: "PUT", body: { wsMinutes: minutes } });
    netModel.ws.until = r.wsUntil;
    if (!minutes) netModel.ws.sockets = [];
    renderWs(); refreshWs().catch(() => {});
  } catch (err) { await sadboxAlert(err.message); }
}

// ---- cutoff switch ----
function renderCutoff() {
  const on = !netModel.cutoff;
  const cb = $("#net-online");
  if (!cb) return;
  cb.checked = on;
  cb.disabled = netModel.isolated === false; // a direct-route VM can't be cut off at the proxy
  $("#net-online-label").textContent = on ? "Internet on" : "Internet off";
  $("#net-switch").classList.toggle("off", !on);
  $("#net-cutoff-banner").hidden = on;
  $("#net-isolation-note").hidden = netModel.isolated !== false;
}

/** Told by the detail view whether the VM is behind the proxy only (null: unknown). */
function setNetIsolation(isolated) {
  netModel.isolated = isolated;
  renderCutoff();
}

async function toggleCutoff(cb) {
  const cutoff = !cb.checked;
  cb.disabled = true;
  try {
    const r = await api(`/api/projects/${netId}/network`, { method: "PUT", body: { cutoff } });
    netModel.cutoff = r.cutoff;
  } catch (err) { await sadboxAlert(err.message); }
  cb.disabled = false;
  renderCutoff();
}

// ---- tabs ----
function setNetTab(tab) {
  netUi.tab = tab; saveNetUi();
  for (const b of document.querySelectorAll("[data-net-tab]")) b.classList.toggle("on", b.dataset.netTab === tab);
  for (const p of document.querySelectorAll(".net-pane")) p.hidden = p.dataset.pane !== tab;
}

function renderNetCounts() {
  const set = (id, n, alert) => { const el = $(`#net-count-${id}`); if (el) { el.textContent = n || ""; el.classList.toggle("alert", !!alert); } };
  const hosts = new Set(netModel.requests.map((r) => r.host));
  const blocked = new Set(netModel.requests.filter((r) => r.decision === "blocked").map((r) => r.host));
  set("activity", hosts.size, false);
  set("rules", activeRules().length);
  set("headers", netModel.headerRules.length);
  const note = $("#net-count-activity");
  if (note) note.title = `${hosts.size} hosts · ${blocked.size} with blocked requests`;
}

function pendingHtml() {
  return netModel.pending.map((p) => {
    // clicking a duration is the answer itself; "forever" would bind a
    // credential to the host for good, so it is not offered for one
    const opts = DUR_OPTS
      .filter(([v]) => p.protocol === "ws" ? ["5m", "30m", "60m"].includes(v) : !(p.credential && v === "forever"))
      .map(([v, l]) => `<button class="durbtn" data-approve-duration="${v}" title="Allow for ${l}">${l}</button>`).join("");
    // a credential ask: send this proxy secret to a host none of its bindings name?
    const cred = p.fetch
      ? `<div class="approval-cred">🔒 wants to read <b>${escapeHtml(p.fetch.name)}</b> from the vault — the VM gets the real value</div>`
      : p.credential
      ? `<div class="approval-cred">🔑 sends <b>${escapeHtml(p.credential.name)}</b> to this host — allowing binds the secret to it</div>`
      : "";
    const who = p.tool ? `<div class="approval-who">Requested by <b>${escapeHtml(p.tool)}</b></div>` : "";
    const scope = p.fetch
      ? "Allowing lets this project read this vault item."
      : p.credential
      ? "Allowing binds this secret to this host for that long."
      : p.protocol === "ws"
      ? "Allowing covers every WebSocket handshake from this project to this host for that long."
      : "Allowing covers every request from this project to this host — other paths and methods included.";
    return `<div class="approval${p.credential || p.fetch ? " cred" : ""}" data-aid="${p.id}">${cred}${who}
      <div class="approval-req">
        <span class="badge">${p.scheme}</span>${p.protocol === "ws" ? ` <span class="badge">ws</span>` : ""}
        <b>${escapeHtml(p.method)}</b>
        <span class="host">${escapeHtml(p.host)}</span><span class="path">${escapeHtml(p.path)}</span>
      </div>
      <div class="hint approval-scope">${scope}</div>
      <div class="approval-actions">
        <span class="hint">Allow for</span>${opts}
        <button class="danger" data-block>Block</button>
      </div>
    </div>`;
  }).join("");
}

function renderPending() {
  const el = $("#net-pending");
  if (!el) return;
  el.innerHTML = netModel.pending.length ? pendingHtml() : "";
  renderToolsAsks();
}

// ---- rule coverage, client side (same matching as the proxy: exact, *.suffix, *) ----
const ruleLive = (r, now = Date.now()) => !r.expires_at || Date.parse(r.expires_at) > now;
const activeRules = () => netModel.rules.filter((r) => ruleLive(r));
function hostCovers(pattern, host) {
  if (pattern === "*") return true;
  if (pattern.startsWith("*.")) { const bare = pattern.slice(2); return host === bare || host.endsWith("." + bare); }
  return pattern === host;
}
/** How a host is treated by rules alone (host-wide rules; path/method rules don't count). */
function hostAccess(host) {
  // a rule that authorises only WebSockets says nothing about ordinary HTTP
  const m = activeRules().filter((r) => !r.path && !r.method && (!r.protocol || r.protocol === "http" || r.protocol === "any") && hostCovers(r.host, host));
  const block = m.find((r) => r.action === "block");
  if (block) return { kind: "blocked", rule: block };
  const own = m.find((r) => r.action === "allow" && r.scope === "project" && r.source !== "vault");
  const glob = m.find((r) => r.action === "allow" && r.scope === "global");
  // a proxy vault item allows the hosts it is bound to, after the rules people wrote
  const vault = m.find((r) => r.action === "allow" && r.source === "vault");
  if (own || glob || vault) return { kind: "allowed", rule: own || glob || vault };
  return { kind: "ask" };
}

// ---- activity: by host (default) or every request ----
let activityTimer = null;
function renderLog() { // (kept name: called whenever requests or rules change)
  // a burst (bun install) can deliver dozens of rows a second; one rebuild
  // every 250 ms is plenty, and the table is not rebuilt per frame (S-05)
  if (activityTimer) return;
  activityTimer = setTimeout(() => { activityTimer = null; renderActivity(); renderNetCounts(); }, 250);
}

const RANGE_MS = { "24h": 86_400_000, "7d": 7 * 86_400_000 };
const RANGE_LABEL = { "24h": "in the last 24 hours", "7d": "in the last 7 days" };
const fmtCount = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function activityRows() {
  const q = netUi.filter.trim().toLowerCase();
  return [...netModel.older, ...netModel.requests].filter((r) =>
    (!netUi.blockedOnly || r.decision === "blocked") &&
    (!q || (r.host + r.path).toLowerCase().includes(q)));
}

/** Per-host groups: from the live rows, or (24h / 7d) from the stored log's summary. */
function hostGroups() {
  const q = netUi.filter.trim().toLowerCase();
  if (netUi.range !== "recent") {
    return (netModel.summary || [])
      .filter((h) => (!netUi.blockedOnly || h.blocked) && (!q || h.host.toLowerCase().includes(q)))
      .map((h) => ({ host: h.host, n: h.requests, ok: h.ok, err: h.errors, blocked: h.blocked, last: h.last,
        creds: new Set(h.credentials), lastErr: h.lastError || "" }));
  }
  const by = new Map();
  for (const r of activityRows()) {
    let g = by.get(r.host);
    if (!g) by.set(r.host, g = { host: r.host, n: 0, ok: 0, err: 0, blocked: 0, last: 0, creds: new Set(), lastErr: "" });
    g.n++; g.last = Math.max(g.last, r.ts);
    if (r.decision === "blocked") { g.blocked++; if (r.error) g.lastErr = r.error; }
    else if (r.status != null && r.status < 400) g.ok++; else g.err++;
    for (const c of r.credentials || []) g.creds.add(c);
  }
  return [...by.values()].sort((a, b) => b.last - a.last);
}

function renderActivity() {
  const el = $("#net-activity");
  if (!el) return;
  const byHost = netUi.mode === "hosts";
  $("#net-range").hidden = !byHost;
  const older = $("#net-older");
  older.hidden = byHost || netModel.noOlder || !netModel.requests.length;
  if (byHost && netUi.range !== "recent" && !netModel.summary) {
    loadSummary();
    el.innerHTML = `<tbody><tr><td class="empty">loading…</td></tr></tbody>`;
    return;
  }
  const groups = byHost ? hostGroups() : null;
  const rows = byHost ? null : activityRows();
  const shown = byHost ? groups.length : rows.length;
  if (byHost && netUi.range !== "recent") {
    const total = (netModel.summary || []).reduce((a, h) => a + h.requests, 0);
    $("#net-activity-note").textContent = `${fmtCount(total, "request")} to ${fmtCount((netModel.summary || []).length, "host")} ${RANGE_LABEL[netUi.range]}`;
  } else {
    const total = netModel.older.length + netModel.requests.length;
    $("#net-activity-note").textContent = total ? `${byHost ? fmtCount(shown, "host") + " · " : ""}${fmtCount(total, "recent request")}` : "";
  }
  if (!shown) {
    const any = netModel.requests.length || (netModel.summary || []).length;
    el.innerHTML = `<tbody><tr><td class="empty">${any ? "nothing matches" : "no requests yet — traffic from the VM shows up here live"}</td></tr></tbody>`;
    return;
  }
  el.innerHTML = byHost ? hostsTable(groups) : requestsTable(rows);
}

// stored-log summary for 24h / 7d: fetched on demand, refreshed (at most every 5 s) as traffic arrives
let summaryAt = 0, summaryTimer = null;
async function loadSummary() {
  const range = netUi.range, id = netId;
  if (range === "recent" || !id) return;
  summaryAt = Date.now();
  try {
    const s = await api(`/api/projects/${id}/net/hosts?since=${Date.now() - RANGE_MS[range]}`);
    if (netId === id && netUi.range === range) { netModel.summary = s; renderActivity(); renderNetCounts(); }
  } catch {}
}
function summaryStale() {
  if (netUi.range === "recent" || netUi.mode !== "hosts") { netModel.summary = null; return; }
  if (summaryTimer) return;
  summaryTimer = setTimeout(() => { summaryTimer = null; loadSummary(); }, Math.max(0, 5000 - (Date.now() - summaryAt)));
}

async function loadOlder(btn) {
  const first = netModel.older[0] || netModel.requests[0];
  if (!first) return;
  btn.disabled = true;
  try {
    const { requests } = await api(`/api/projects/${netId}/net/requests?before=${first.ts}&limit=200`);
    const seen = new Set([...netModel.older, ...netModel.requests].map((r) => r.id));
    const fresh = requests.filter((r) => !seen.has(r.id));
    netModel.older = [...fresh, ...netModel.older].slice(-1_000); // bounded (S-05)
    if (requests.length < 200 || netModel.older.length >= 1_000) netModel.noOlder = true;
    renderActivity();
  } catch (err) { await sadboxAlert(err.message); }
  btn.disabled = false;
}

function accessCell(host) {
  const a = hostAccess(host);
  if (a.kind === "blocked") return `<span class="acc blocked" title="block rule ${escapeHtml(a.rule.host)}">blocked · ${a.rule.scope === "global" ? "all projects" : "this project"}</span>`;
  if (a.kind === "allowed") {
    const exp = a.rule.expires_at ? ` until ${fmtClock(Date.parse(a.rule.expires_at))}` : "";
    const via = a.rule.host !== host ? ` via ${escapeHtml(a.rule.host)}` : "";
    if (a.rule.source === "vault") {
      return `<span class="acc allowed" title="allowed because vault item ${escapeHtml(a.rule.secret_name)} is bound to ${escapeHtml(a.rule.host)}">allowed · 🔑 ${escapeHtml(a.rule.secret_name)}</span><span class="hint">${via}${exp}</span>`;
    }
    return `<span class="acc allowed" title="allow rule ${escapeHtml(a.rule.host)}${exp}">allowed · ${a.rule.scope === "global" ? "all projects" : "this project"}</span><span class="hint">${via}${exp}</span>`;
  }
  return `<span class="acc ask" title="no rule — each new request waits for approval">asks</span>`;
}

function hostActions(host) {
  const a = hostAccess(host);
  const h = escapeHtml(host);
  const btn = (attrs, label, title) => `<button type="button" class="mini" ${attrs} title="${title}">${label}</button>`;
  if (a.kind === "allowed" && a.rule.source === "vault") {
    return btn(`data-host-rule="block" data-host="${h}" data-scope="project"`, "Block", `Block ${h} for this project`);
  }
  if (a.kind === "allowed") {
    // this project's allow rule can be widened to every project, and a global one narrowed to this project
    return a.rule.host === host
      ? btn(`data-move-rule="${a.rule.id}" data-to="${a.rule.scope === "global" ? "project" : "global"}"`,
          a.rule.scope === "global" ? "→ this project" : "→ all projects",
          a.rule.scope === "global" ? `Allow ${h} for this project only` : `Allow ${h} for every project`)
        + btn(`data-host-rule="block" data-host="${h}" data-scope="project"`, "Block", `Block ${h} for this project`)
      : btn(`data-host-rule="block" data-host="${h}" data-scope="project"`, "Block", `Block ${h} for this project`);
  }
  if (a.kind === "blocked") return a.rule.host === host ? btn(`data-del-rule="${a.rule.id}"`, "Unblock", `Remove the block rule for ${h}`) : "";
  return btn(`data-host-rule="allow" data-host="${h}" data-scope="project"`, "Allow", `Allow ${h} for this project`)
    + btn(`data-host-rule="allow" data-host="${h}" data-scope="global"`, "Allow for all", `Allow ${h} for every project`);
}

// a time of day, with the date in front once it isn't today (the log keeps a week)
const fmtWhen = (ts) => new Date(ts).toDateString() === new Date().toDateString() ? fmtClock(ts)
  : `${new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${fmtClock(ts).slice(0, 5)}`;

function hostsTable(groups) {
  return `<thead><tr><th>host</th><th class="num">requests</th><th>results</th><th>access</th><th>last</th><th></th></tr></thead>
    <tbody>${groups.map((g) => {
      const res = [g.ok && `<span class="s2xx">${g.ok} ok</span>`, g.err && `<span class="s4xx">${g.err} error</span>`,
        g.blocked && `<span class="sblk" title="${escapeHtml(g.lastErr)}">${g.blocked} blocked</span>`].filter(Boolean).join(" · ");
      const creds = [...g.creds].map((n) => `<span class="cchip in" title="real value swapped in by the proxy">🔑 ${escapeHtml(n)}</span>`).join("");
      return `<tr class="${g.blocked && !g.ok ? "dec-blocked" : ""}">
        <td class="np"><span class="host">${escapeHtml(g.host)}</span>${creds}</td>
        <td class="mono num">${g.n}</td>
        <td class="res">${res}</td>
        <td class="acc-cell">${accessCell(g.host)}</td>
        <td class="mono">${fmtWhen(g.last)}</td>
        <td class="rowact">${hostActions(g.host)}</td>
      </tr>`;
    }).join("")}</tbody>`;
}

function requestsTable(rows) {
  // the live window, plus the most recent older pages; at most 600 rows are
  // drawn, however much was paged back (S-05)
  const shown = rows.slice(-600).reverse();
  return `<thead><tr><th>time</th><th>method</th><th>host / path</th><th>status</th><th>decision</th><th class="num">size</th></tr></thead>
    <tbody>${shown.map((r) => {
      const s = r.status;
      const sc = s == null ? "" : s >= 500 ? "s5xx" : s >= 400 ? "s4xx" : s >= 300 ? "s3xx" : "s2xx";
      return `<tr class="dec-${r.decision}">
        <td class="mono">${fmtWhen(r.ts)}</td>
        <td>${escapeHtml(r.method)}${r.protocol === "ws" ? ` <span class="badge">ws</span>` : ""}</td>
        <td class="np"><span class="host">${escapeHtml(r.host)}</span><span class="path">${escapeHtml(r.path)}</span>${credChips(r)}</td>
        <td class="mono ${sc}">${s ?? "—"}</td>
        <td><span class="decb ${r.decision}"${r.error ? ` title="${escapeHtml(r.error)}"` : ""}>${r.decision}</span></td>
        <td class="mono num">${fmtBytes(r.respBytes)}</td>
      </tr>`;
    }).join("")}</tbody>`;
}

// proxy secrets on a log row: swapped in, scrubbed from the response, or seen in the URL
function credChips(r) {
  const chip = (cls, icon, names, title) => (names || []).map((n) =>
    `<span class="cchip ${cls}" title="${title}">${icon} ${escapeHtml(n)}</span>`).join("");
  return chip("in", "🔑", r.credentials, "real value swapped in by the proxy")
    + chip("red", "⇄", r.redacted, "real value scrubbed from the response headers")
    + chip("url", "⚠", r.credentialInUrl, "placeholder in the URL — never swapped")
    + chip("url", "⚠", r.urlSecretParams, "credential-like value in the URL; the log keeps only a fingerprint");
}

// ---- rules: this project's and every project's, each movable to the other side ----
function ruleRow(r) {
  const live = ruleLive(r);
  const exp = r.expires_at ? ` <span class="hint">${live ? "until" : "expired"} ${fmtClock(Date.parse(r.expires_at))}</span>` : "";
  const parts = [r.host];
  if (r.path) parts.push("path:" + r.path);
  if (r.method) parts.push(r.method);
  if (r.protocol === "ws") parts.push("ws only");
  else if (r.protocol === "any") parts.push("http + ws");
  if (r.source === "vault") {
    // derived from a proxy vault item's binding: it goes when the binding or the access does
    return `<div class="rule${live ? "" : " expired"}">
    <span class="ract ${r.action}">${r.action}</span>
    <span class="rspec">${escapeHtml(parts.join(" · "))}${exp}</span>
    <span class="rsrc" title="Allowed because vault item ${escapeHtml(r.secret_name)} is bound to this host. Remove the binding, or this project's access to the item, to take it away.">🔑 vault · ${escapeHtml(r.secret_name)}</span>
  </div>`;
  }
  const move = r.scope === "global"
    ? `<button type="button" class="mini" data-move-rule="${r.id}" data-to="project" title="Make this rule apply to this project only">→ this project</button>`
    : `<button type="button" class="mini" data-move-rule="${r.id}" data-to="global" title="Make this rule apply to every project">→ all projects</button>`;
  return `<div class="rule${live ? "" : " expired"}">
    <span class="ract ${r.action}">${r.action}</span>
    <span class="rspec">${escapeHtml(parts.join(" · "))}${exp}</span>
    ${live ? move : ""}
    <button class="link-del" data-del-rule="${r.id}" title="delete">✕</button>
  </div>`;
}

function renderRules() {
  const el = $("#net-rules");
  if (!el) return;
  const now = Date.now();
  const expired = netModel.rules.filter((r) => !ruleLive(r, now));
  const shown = netUi.showExpired ? netModel.rules : netModel.rules.filter((r) => ruleLive(r, now));
  // allow before block, then by host, so a long list reads like a list
  const order = (a, b) => a.action.localeCompare(b.action) || a.host.localeCompare(b.host);
  const group = (title, hint, rules) => `<div class="rule-group">
    <div class="net-subhead">${title} <span class="hint">${hint}</span></div>
    ${rules.length ? rules.sort(order).map(ruleRow).join("") : `<div class="empty">none</div>`}
  </div>`;
  el.innerHTML =
    group("This project", "only this VM", shown.filter((r) => r.scope !== "global"))
    + group("All projects", "global — every VM", shown.filter((r) => r.scope === "global"))
    + (expired.length ? `<button type="button" class="link-add" data-toggle-expired>${netUi.showExpired ? "hide" : "show"} ${expired.length} expired</button>` : "");
  renderNetCounts();
}

function renderHeaders() {
  const el = $("#net-headers");
  if (!el) return;
  if (!netModel.headerRules.length) { el.innerHTML = `<div class="empty">no header rules</div>`; renderNetCounts(); return; }
  el.innerHTML = netModel.headerRules.map((r) => {
    let spec;
    if (r.op !== "set") spec = `remove ${escapeHtml(r.header)}`;
    else if (r.value_secret_id) spec = `${escapeHtml(r.header)} ← <span class="secref">🔑 ${escapeHtml(r.value_secret_name || "secret")}</span>`;
    else spec = `${escapeHtml(r.header)}: ${escapeHtml(r.value || "")}`;
    return `<div class="rule">
      <span class="ract ${r.direction === "request" ? "allow" : "block"}">${r.direction}</span>
      <span class="rscope">${r.scope === "global" ? "all projects" : "this project"}</span>
      <span class="rspec">${escapeHtml(r.host)} · ${spec}</span>
      <button class="link-del" data-del-header="${r.id}" title="delete">✕</button>
    </div>`;
  }).join("");
  renderNetCounts();
}

function bindNetHandlers(el) {
  el.addEventListener("click", async (e) => {
    const appr = e.target.closest(".approval");
    const allow = e.target.closest("[data-approve-duration]");
    if (appr && allow) {
      return sendApproval(appr.dataset.aid, "allow", allow.dataset.approveDuration);
    }
    if (appr && e.target.closest("[data-block]")) {
      // a credential block refuses this request only (no rule) — the host itself stays reachable
      const cred = appr.classList.contains("cred");
      return sendApproval(appr.dataset.aid, "block", cred ? "once" : "forever");
    }
    const tab = e.target.closest("[data-net-tab]");
    if (tab) return setNetTab(tab.dataset.netTab);
    const mode = e.target.closest("[data-net-mode]");
    if (mode) {
      netUi.mode = mode.dataset.netMode; saveNetUi();
      for (const b of el.querySelectorAll("[data-net-mode]")) b.classList.toggle("on", b === mode);
      return renderActivity();
    }
    if (e.target.closest("[data-toggle-expired]")) { netUi.showExpired = !netUi.showExpired; saveNetUi(); return renderRules(); }
    const hr = e.target.closest("[data-host-rule]");
    if (hr) {
      const base = hr.dataset.scope === "global" ? "/api/net/rules" : `/api/projects/${netId}/net/rules`;
      hr.disabled = true;
      try { await api(base, { method: "POST", body: { action: hr.dataset.hostRule, host: hr.dataset.host } }); await reloadNetRules(); }
      catch (err) { hr.disabled = false; await sadboxAlert(err.message); }
      return;
    }
    const mv = e.target.closest("[data-move-rule]");
    if (mv) {
      mv.disabled = true;
      try { await api(`/api/projects/${netId}/net/rules/${mv.dataset.moveRule}`, { method: "PATCH", body: { scope: mv.dataset.to } }); await reloadNetRules(); }
      catch (err) { mv.disabled = false; await sadboxAlert(err.message); }
      return;
    }
    const dr = e.target.closest("[data-del-rule]");
    if (dr) { try { await api(`/api/net/rules/${dr.dataset.delRule}`, { method: "DELETE" }); } catch {} return reloadNetRules(); }
    const dh = e.target.closest("[data-del-header]");
    if (dh) { try { await api(`/api/net/headers/${dh.dataset.delHeader}`, { method: "DELETE" }); } catch {} return reloadNetRules(); }
  });
  el.querySelector("#net-online").addEventListener("change", (e) => toggleCutoff(e.target));
  el.addEventListener("click", (e) => {
    const min = e.target.closest("[data-ws-min]");
    if (min) return setWsGrant(Number(min.dataset.wsMin));
    if (e.target.closest("[data-ws-off]")) return setWsGrant(0);
    const kill = e.target.closest("[data-ws-kill]");
    if (kill) {
      api(`/api/projects/${netId}/ws/${kill.dataset.wsKill}`, { method: "DELETE" })
        .then(() => refreshWs()).catch((err) => sadboxAlert(err.message));
    }
  });
  el.querySelector("#net-filter").addEventListener("input", (e) => {
    const value = e.target.value;
    clearTimeout(netFilterTimer);
    netFilterTimer = setTimeout(() => { netFilterTimer = null; netUi.filter = value; renderActivity(); }, 200);
  });
  el.querySelector("#net-range").addEventListener("change", (e) => {
    netUi.range = e.target.value; saveNetUi(); netModel.summary = null; renderActivity();
  });
  el.querySelector("#net-older").addEventListener("click", (e) => loadOlder(e.target));
  el.querySelector("#net-blocked-only").addEventListener("change", (e) => { netUi.blockedOnly = e.target.checked; saveNetUi(); renderActivity(); });
  el.querySelector("#net-rule-add").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const base = f.get("scope") === "global" ? "/api/net/rules" : `/api/projects/${netId}/net/rules`;
    try {
      const protocol = f.get("protocol") || "http";
      const minutes = Number(f.get("expiresIn") || (protocol === "http" ? 0 : 60));
      await api(base, {
        method: "POST",
        body: {
          action: f.get("action"), host: f.get("host"), path: f.get("path") || undefined,
          protocol,
          expiresAt: minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : undefined,
        },
      });
      e.target.reset(); reloadNetRules();
    } catch (err) { await sadboxAlert(err.message); }
  });
  const hf = el.querySelector("#net-header-add");
  ["direction", "op", "valueSource", "scope"].forEach((n) => hf[n].addEventListener("change", syncHeaderForm));
  hf.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const isSet = f.get("op") === "set";
    const useSecret = isSet && f.get("valueSource") === "secret";
    const base = f.get("scope") === "global" ? "/api/net/headers" : `/api/projects/${netId}/net/headers`;
    try {
      await api(base, {
        method: "POST",
        body: {
          direction: f.get("direction"), op: f.get("op"), host: f.get("host"), header: f.get("header"),
          value: isSet && !useSecret ? (f.get("value") || "") : undefined,
          valueSecretId: useSecret ? (f.get("valueSecretId") || undefined) : undefined,
        },
      });
      e.target.reset(); syncHeaderForm(); reloadNetRules();
    } catch (err) { await sadboxAlert(err.message); }
  });
  syncHeaderForm();
}

async function sendApproval(aid, action, duration) {
  try {
    await api(`/api/projects/${netId}/net/approvals/${aid}`, { method: "POST", body: { action, duration } });
    netModel.pending = netModel.pending.filter((p) => p.id !== aid);
    renderPending();
  } catch (err) { await sadboxAlert(err.message); }
}

// approvals shown in the Tools card use the same pending model (and the same
// endpoint) as the Network panel
document.addEventListener("click", (e) => {
  const appr = e.target.closest("#tools-asks .approval");
  if (!appr) return;
  const allow = e.target.closest("[data-approve-duration]");
  if (allow) return sendApproval(appr.dataset.aid, "allow", allow.dataset.approveDuration);
  if (e.target.closest("[data-block]")) {
    const cred = appr.classList.contains("cred");
    return sendApproval(appr.dataset.aid, "block", cred ? "once" : "forever");
  }
});

const fmtClock = (ts) => new Date(ts).toTimeString().slice(0, 8);

// sign out (the link only shows when sign-in is enabled)
fetch("/api/auth/status").then((r) => r.json()).then((s) => { $("#nav-signout").hidden = !s.enabled; }).catch(() => {});
$("#nav-signout").onclick = async (e) => {
  e.preventDefault();
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  location.href = "/login";
};

// boot: secrets cache first (for create-form checkboxes), then route
refreshVault().catch(() => {}).then(() => { if (!location.hash) location.hash = "home"; else route(); });
setInterval(() => {
  if (document.hidden) return; // a background tab asks for nothing (Q-05)
  if (!$("#view-projects").hidden) refreshProjects();
  refreshNavTree(); // the sidebar is always visible — keep its state dots current
}, 5000);
setInterval(() => {
  if (document.hidden) return;
  if (!$("#view-home").hidden) refreshServiceStatus();
}, 5000);
