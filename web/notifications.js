// Browser notifications with a sound for approvals waiting on the user.
//
// Every sadbox page loads this: it listens to the app-wide approval stream
// (/api/notifications/stream), applies the app-wide defaults and per-project
// overrides (/api/notifications), and when this browser is not active — the
// tab is hidden or the window is unfocused, and no other sadbox tab is active —
// raises a Web Notification and plays a chime. The chime is generated with the
// Web Audio API so there is no audio asset to fetch, and `silent: true` on the
// Notification keeps the OS sound separate so the app-wide/project mute switch
// is the only sound control.
//
//   window.sadboxNotifications.permission()        "default" | "granted" | "denied" | "unsupported"
//   window.sadboxNotifications.requestPermission() -> Promise<permission>
//   window.sadboxNotifications.testNotification({ sound }) -> Promise<boolean>
//   window.sadboxNotifications.playChime()
//   window.sadboxNotifications.refreshConfig()
//   window.sadboxNotifications.configChanged()     refresh + tell other tabs
(function () {
  const STREAM_URL = "/api/notifications/stream";
  const CONFIG_URL = "/api/notifications";
  const ACTIVE_KEY = "sadbox.notifications.activeTab";
  const CLAIM_KEY = "sadbox.notifications.claims";
  const ACTIVE_TTL_MS = 6000;
  const CLAIM_TTL_MS = 10 * 60_000;
  const CONFIG_TTL_MS = 10_000;
  const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  let config = { defaults: { enabled: true, sound: true }, projects: {} };
  let configAt = 0;
  let configPromise = null;
  let es = null;
  let retryTimer = null;
  let started = false;
  let audioCtx = null;
  let lastChimeAt = 0;
  let names = {}; // project id -> name, from the stream snapshot/events
  const shown = new Map(); // approval id -> Notification

  // ---- browser permission ----
  const supported = () => typeof window.Notification !== "undefined";
  const permission = () => (supported() ? Notification.permission : "unsupported");

  function emit(name, detail) {
    try { window.dispatchEvent(new CustomEvent(name, { detail })); } catch {}
  }

  function requestPermission() {
    if (!supported()) return Promise.resolve("unsupported");
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        const state = value || permission();
        emit("sadbox:notifications-permission", state);
        resolve(state);
      };
      try {
        const r = Notification.requestPermission(finish);
        if (r && typeof r.then === "function") r.then(finish, () => finish(permission()));
        else if (Notification.permission !== "default") finish(Notification.permission);
      } catch {
        finish(permission());
      }
    });
  }

  // ---- is any sadbox tab active? ----
  function readActive() {
    try {
      const v = JSON.parse(localStorage.getItem(ACTIVE_KEY) || "null");
      return v && typeof v.id === "string" ? v : null;
    } catch { return null; }
  }
  function writeActive(active) {
    try {
      if (active) localStorage.setItem(ACTIVE_KEY, JSON.stringify({ id: TAB_ID, at: Date.now() }));
      else if (readActive()?.id === TAB_ID) localStorage.removeItem(ACTIVE_KEY);
    } catch {}
  }
  const locallyActive = () => document.visibilityState === "visible" && document.hasFocus();
  function syncActive() {
    writeActive(locallyActive());
  }
  function userIsActive() {
    if (locallyActive()) return true;
    const cur = readActive();
    return !!cur && cur.id !== TAB_ID && Date.now() - cur.at < ACTIVE_TTL_MS;
  }

  // ---- dedupe across tabs: one notification/sound per approval ----
  function readClaims() {
    try {
      const v = JSON.parse(localStorage.getItem(CLAIM_KEY) || "{}");
      return v && typeof v === "object" ? v : {};
    } catch { return {}; }
  }
  function writeClaims(claims) {
    try { localStorage.setItem(CLAIM_KEY, JSON.stringify(claims)); } catch {}
  }
  function tryClaim(id) {
    const now = Date.now();
    const claims = readClaims();
    for (const [key, at] of Object.entries(claims)) {
      if (!(now - Number(at) < CLAIM_TTL_MS)) delete claims[key];
    }
    if (claims[id]) return false;
    claims[id] = now;
    writeClaims(claims);
    return true;
  }
  async function claim(id) {
    try {
      if (navigator.locks && typeof navigator.locks.request === "function") {
        return await navigator.locks.request(`sadbox-notification-${id}`, () => tryClaim(id));
      }
    } catch {}
    return tryClaim(id);
  }
  function releaseClaim(id) {
    const claims = readClaims();
    if (id in claims) {
      delete claims[id];
      writeClaims(claims);
    }
  }

  // ---- sound: a short two-note chime, primed by the first user gesture ----
  function audioContext() {
    if (audioCtx) return audioCtx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try { audioCtx = new Ctx(); } catch { audioCtx = null; }
    return audioCtx;
  }
  function primeAudio() {
    const ctx = audioContext();
    if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
  }
  function playChime(force = false) {
    const now = Date.now();
    if (!force && now - lastChimeAt < 1200) return;
    lastChimeAt = now;
    const ctx = audioContext();
    if (!ctx) return;
    const start = () => {
      const t0 = ctx.currentTime + 0.01;
      const notes = [[880, 0, 0.16], [1174.66, 0.14, 0.24]]; // A5 → D6
      for (const [freq, off, dur] of notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, t0 + off);
        gain.gain.setValueAtTime(0.0001, t0 + off);
        gain.gain.exponentialRampToValueAtTime(0.2, t0 + off + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + off + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + off);
        osc.stop(t0 + off + dur + 0.03);
      }
    };
    if (ctx.state === "suspended") ctx.resume().then(start).catch(() => {});
    else start();
  }

  // ---- app-wide defaults + per-project overrides ----
  function dispatchConfig() {
    emit("sadbox:notifications-config", config);
  }
  function refreshConfig(force = true) {
    if (!force && (configPromise || (configAt && Date.now() - configAt < CONFIG_TTL_MS))) {
      return configPromise || Promise.resolve(config);
    }
    let p;
    p = fetch(CONFIG_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      if (data && data.defaults) {
        config = {
          defaults: {
            enabled: data.defaults.enabled !== false,
            sound: data.defaults.sound !== false,
          },
          projects: data.projects || {},
        };
        configAt = Date.now();
        dispatchConfig();
      }
      return config;
    }).catch(() => config).finally(() => {
      if (configPromise === p) configPromise = null;
    });
    configPromise = p;
    return p;
  }
  function effectiveFor(projectId) {
    const known = projectId ? config.projects[projectId] : null;
    if (known) return known;
    return {
      enabled: config.defaults.enabled,
      sound: config.defaults.sound,
      overrides: { enabled: null, sound: null },
    };
  }
  let channel = null;
  try {
    if ("BroadcastChannel" in window) {
      channel = new BroadcastChannel("sadbox-notifications");
      channel.onmessage = (e) => {
        if (e.data && e.data.type === "config-changed") refreshConfig(true);
      };
    }
  } catch {}
  function configChanged() {
    refreshConfig(true);
    try { channel?.postMessage({ type: "config-changed" }); } catch {}
  }

  // ---- notifications ----
  function approvalCopy(p, projectName) {
    const name = projectName || names[p.projectId] || p.projectName || "Project";
    const who = p.tool ? String(p.tool) : "A program in the VM";
    if (p.fetch) {
      return {
        title: `${name} — vault approval needed`,
        body: `${who} wants to read ${p.fetch.name} from the vault.`,
      };
    }
    if (p.credential) {
      return {
        title: `${name} — secret approval needed`,
        body: `${who} wants to send ${p.credential.name} to ${p.host}.`,
      };
    }
    const url = `${p.scheme}://${p.host}${p.path}`;
    let body = `${who} wants to reach ${url}`;
    if (body.length > 220) body = `${body.slice(0, 217)}…`;
    return { title: `${name} — approval needed`, body };
  }

  function showBrowserNotification(p, projectName) {
    if (permission() !== "granted") return;
    const copy = approvalCopy(p, projectName);
    let n;
    try {
      n = new Notification(copy.title, {
        body: copy.body,
        tag: `sadbox-approval-${p.id}`,
        icon: "/favicon-32.png",
        badge: "/favicon-32.png",
        silent: true,
        requireInteraction: true,
        data: { projectId: p.projectId, approvalId: p.id },
      });
    } catch { return; }
    shown.set(p.id, n);
    n.onclick = () => {
      try { n.close(); } catch {}
      window.focus();
      const hash = `#project/${encodeURIComponent(p.projectId)}`;
      if (location.pathname === "/" || location.pathname === "") {
        if (location.hash === hash) return;
        location.hash = hash;
      } else {
        const tab = window.open(`/${hash}`, "_blank");
        if (tab) { try { tab.opener = null; } catch {} }
        else location.href = `/${hash}`;
      }
    };
    n.onclose = () => {
      if (shown.get(p.id) === n) shown.delete(p.id);
    };
  }

  async function maybeNotify(p, projectName) {
    if (!p || !p.id || !p.projectId) return;
    await refreshConfig(false);
    const eff = effectiveFor(p.projectId);
    if (!eff.enabled) return;
    if (userIsActive()) return;
    if (!(await claim(p.id))) return;
    if (userIsActive()) { releaseClaim(p.id); return; }
    if (eff.sound) playChime();
    showBrowserNotification(p, projectName);
  }

  function resolvePending(id) {
    releaseClaim(id);
    const n = shown.get(id);
    if (n) {
      shown.delete(id);
      try { n.close(); } catch {}
    }
  }

  function connectStream() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    try { es?.close(); } catch {}
    const source = new EventSource(STREAM_URL);
    es = source;
    source.onmessage = (e) => {
      if (es !== source) return;
      let ev; try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.type === "snapshot") {
        names = { ...names, ...(ev.projects || {}) };
        for (const p of ev.pending || []) {
          maybeNotify(p, p.projectName || names[p.projectId]).catch(() => {});
        }
      } else if (ev.type === "pending" && ev.pending) {
        if (ev.projectName && ev.pending.projectId) names[ev.pending.projectId] = ev.projectName;
        maybeNotify(ev.pending, ev.projectName).catch(() => {});
      } else if (ev.type === "pending-resolved" && ev.id) {
        resolvePending(ev.id);
      }
    };
    source.onerror = () => {
      if (es !== source) return;
      try { source.close(); } catch {}
      es = null;
      if (retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!es) connectStream();
      }, 5_000);
    };
  }

  async function testNotification(opts = {}) {
    let perm = permission();
    if (perm === "default") perm = await requestPermission();
    if (perm === "unsupported") throw new Error("This browser does not support notifications");
    if (perm === "denied") throw new Error("Browser notifications are blocked for this site — allow them in your browser's site settings");
    if (opts.sound !== false) playChime(true);
    let n;
    try {
      n = new Notification("sadbox — test notification", {
        body: "You'll get notifications like this when an agent or VM waits for your approval.",
        tag: "sadbox-test",
        icon: "/favicon-32.png",
        silent: true,
      });
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
    setTimeout(() => { try { n.close(); } catch {} }, 6000);
    return true;
  }

  function start() {
    if (started) return;
    started = true;
    syncActive();
    setInterval(() => {
      if (locallyActive()) writeActive(true);
      else if (readActive()?.id === TAB_ID) {
        try { localStorage.removeItem(ACTIVE_KEY); } catch {}
      }
    }, 2000);
    for (const ev of ["visibilitychange", "focus", "blur", "pageshow", "pagehide"]) {
      addEventListener(ev, syncActive);
    }
    addEventListener("pointerdown", () => { syncActive(); primeAudio(); }, true);
    addEventListener("keydown", () => { syncActive(); primeAudio(); }, true);
    addEventListener("beforeunload", () => {
      const cur = readActive();
      if (cur?.id === TAB_ID) { try { localStorage.removeItem(ACTIVE_KEY); } catch {} }
    });
    addEventListener("online", () => {
      refreshConfig(true);
      if (!es) connectStream();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshConfig(true);
    });
    refreshConfig(true);
    setInterval(() => { if (!document.hidden) refreshConfig(true); }, 60_000);
    connectStream();
  }

  window.sadboxNotifications = {
    permission,
    requestPermission,
    refreshConfig,
    configChanged,
    effectiveFor,
    playChime: () => playChime(true),
    testNotification,
  };

  if (document.readyState === "loading") addEventListener("DOMContentLoaded", start);
  else start();
})();
