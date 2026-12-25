// Prompt when a live agent's context window is filling up (above the
// configured threshold, default 70%).
// Shared by the terminal, editor and main pages. Polls the lightweight
// supervisor endpoint (the history store is mounted on the host, so this does
// not run a command in the VM) and offers to type /compact into the agent's
// terminal — the app-built modal, never a browser alert.
//
//   sadboxAgentContext({ projectId, name })   // terminal / editor pages
//   // on "/" the script starts itself and follows #project/<id>.
(function () {
  const CSS = `
  dialog.sb-ctx {
    width: min(460px, 92vw); max-height: min(82vh, 660px); padding: 0; margin: auto;
    background: #14141c; color: #e6e6ef; border: 1px solid #2a2a3a; border-radius: 14px;
    box-shadow: 0 24px 70px #000c, 0 0 0 1px #ffffff0a inset;
    font: 14px/1.5 system-ui, -apple-system, sans-serif; overflow: hidden;
  }
  dialog.sb-ctx::backdrop { background: rgba(0, 0, 0, 0.58); backdrop-filter: blur(2px); }
  .sb-ctx .ctx-body { padding: 20px 20px 0; }
  .sb-ctx .ctx-badge {
    display: inline-flex; align-items: center; gap: 6px; margin-bottom: 10px;
    background: #2a1d0b; color: #f5b544; border: 1px solid #6b4a12; border-radius: 999px;
    padding: 2px 9px; font-size: 11px; font-weight: 700; letter-spacing: .3px; text-transform: uppercase;
  }
  .sb-ctx .ctx-title { margin: 0; font-size: 16px; font-weight: 600; color: #f2f2f8; }
  .sb-ctx .ctx-desc { margin: 8px 0 0; color: #a4a4b8; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
  .sb-ctx .ctx-desc b { color: #e6e6ef; font-weight: 600; }
  .sb-ctx .ctx-bar { height: 7px; margin: 14px 0 0; border-radius: 99px; background: #0e0e15; border: 1px solid #262636; overflow: hidden; }
  .sb-ctx .ctx-bar span { display: block; height: 100%; background: linear-gradient(90deg, #e0a13a, #f5b544); border-radius: 99px; }
  .sb-ctx .ctx-err { margin: 10px 0 0; color: #ff8b8b; font-size: 12px; white-space: pre-wrap; }
  .sb-ctx .ctx-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 18px 20px 20px; flex-wrap: wrap; }
  .sb-ctx .ctx-btn {
    background: #22222e; color: #e6e6ef; border: 1px solid #2e2e40; border-radius: 8px;
    padding: 7px 14px; font: 500 13px/1.3 system-ui, -apple-system, sans-serif; cursor: pointer;
  }
  .sb-ctx .ctx-btn:hover { border-color: #5b8cff; }
  .sb-ctx .ctx-btn:focus-visible { outline: 2px solid #5b8cff; outline-offset: 2px; }
  .sb-ctx .ctx-btn.primary { background: #5b8cff; border-color: #5b8cff; color: #fff; }
  .sb-ctx .ctx-btn.primary:hover { filter: brightness(1.08); }
  .sb-ctx .ctx-btn:disabled { opacity: .55; cursor: default; }
  #sb-ctx-toast {
    position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%) translateY(8px); z-index: 90;
    max-width: min(520px, calc(100vw - 24px)); background: #14141c; color: #e6e6ef;
    border: 1px solid #2a2a3a; border-radius: 10px; padding: 9px 14px;
    box-shadow: 0 12px 36px #000a; font: 13px system-ui, -apple-system, sans-serif;
    opacity: 0; pointer-events: none; transition: opacity .15s ease, transform .15s ease;
  }
  #sb-ctx-toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  @media (max-width: 480px) {
    .sb-ctx .ctx-actions { flex-direction: column-reverse; }
    .sb-ctx .ctx-btn { width: 100%; padding: 9px 14px; }
  }
  `;

  const TOOL_LABEL = { claude: "Claude Code", omp: "omp", opencode: "opencode" };
  const POLL_MS = 12_000;
  const DISMISS_MS = 10 * 60_000;
  const COMPACT_WAIT_MS = 2 * 60_000;
  const STORAGE_PREFIX = "sadbox.agent-context.";
  let styleAdded = false;
  let toastEl = null;
  let toastTimer = 0;

  function ensureStyle() {
    if (styleAdded) return;
    styleAdded = true;
    document.head.appendChild(Object.assign(document.createElement("style"), { textContent: CSS }));
  }

  const fmtTokens = (n) => {
    if (!Number.isFinite(n)) return "?";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
    return String(n);
  };

  function toast(message) {
    ensureStyle();
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "sb-ctx-toast";
      document.body.append(toastEl);
    }
    toastEl.textContent = message;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 3500);
  }

  function readDismissed(projectId) {
    try {
      const v = JSON.parse(sessionStorage.getItem(STORAGE_PREFIX + projectId) || "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  }
  function writeDismissed(projectId, value) {
    try { sessionStorage.setItem(STORAGE_PREFIX + projectId, JSON.stringify(value)); } catch {}
  }
  function keyOf(s) { return `${s.tool}:${s.id}`; }

  /** One prompt at a time; resolves when the user picks Compact or Cancel. */
  function openPrompt(projectId, ctx) {
    ensureStyle();
    return new Promise((resolve) => {
      const label = TOOL_LABEL[ctx.tool] || ctx.tool;
      const pct = Math.round(ctx.percent);
      const dlg = document.createElement("dialog");
      dlg.className = "sb-ctx";
      dlg.setAttribute("role", "dialog");
      dlg.setAttribute("aria-modal", "true");
      const uid = `sb-ctx-${Math.random().toString(36).slice(2, 8)}`;
      dlg.setAttribute("aria-labelledby", `${uid}-title`);
      dlg.setAttribute("aria-describedby", `${uid}-desc`);

      const body = document.createElement("div");
      body.className = "ctx-body";
      const badge = document.createElement("div");
      badge.className = "ctx-badge";
      badge.textContent = `Context ${pct}% full`;
      const title = document.createElement("h2");
      title.className = "ctx-title";
      title.id = `${uid}-title`;
      title.textContent = `${label} conversation is filling up`;
      const desc = document.createElement("p");
      desc.className = "ctx-desc";
      desc.id = `${uid}-desc`;
      // textContent keeps the conversation's title (which the agent wrote) inert
      desc.append(
        `${label} is using ${pct}% of its context window for `,
        Object.assign(document.createElement("b"), { textContent: `“${ctx.title}”` }),
        ` (${fmtTokens(ctx.tokens)} of ${fmtTokens(ctx.contextWindow)} tokens). As context grows, replies get slower and less accurate. Compact the conversation now to free up space?`,
      );
      const bar = document.createElement("div");
      bar.className = "ctx-bar";
      const fill = document.createElement("span");
      fill.style.width = `${Math.max(0, Math.min(100, ctx.percent)).toFixed(0)}%`;
      bar.append(fill);
      const error = document.createElement("p");
      error.className = "ctx-err";
      const actions = document.createElement("div");
      actions.className = "ctx-actions";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "ctx-btn";
      cancel.textContent = "Cancel";
      const compact = document.createElement("button");
      compact.type = "button";
      compact.className = "ctx-btn primary";
      compact.textContent = "Compact conversation";
      actions.append(cancel, compact);
      body.append(badge, title, desc, bar, error);
      dlg.append(body, actions);
      document.body.append(dlg);

      let settled = false;
      const dismiss = (compacted) => {
        if (settled) return;
        settled = true;
        if (dlg.open) dlg.close();
        dlg.remove();
        const store = readDismissed(projectId);
        store[keyOf(ctx)] = { percent: ctx.percent, at: Date.now(), compacted: !!compacted };
        writeDismissed(projectId, store);
        resolve();
      };

      cancel.onclick = () => dismiss(false);
      dlg.addEventListener("cancel", (e) => { e.preventDefault(); dismiss(false); });
      dlg.addEventListener("click", (e) => { if (e.target === dlg) dismiss(false); });
      dlg.addEventListener("close", () => { if (!settled) dismiss(false); }, { once: true });

      compact.onclick = async () => {
        compact.disabled = true;
        cancel.disabled = true;
        compact.textContent = "Compacting…";
        error.textContent = "";
        try {
          const r = await fetch(`/api/projects/${encodeURIComponent(projectId)}/agent-context/compact`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ tool: ctx.tool, sessionId: ctx.id }),
            signal: AbortSignal.timeout(20_000),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data.error || r.statusText || `HTTP ${r.status}`);
          dismiss(true);
          toast(`Asked ${label} to compact “${ctx.title}”.`);
        } catch (e) {
          compact.disabled = false;
          cancel.disabled = false;
          compact.textContent = "Compact conversation";
          error.textContent = `Could not compact the conversation: ${e instanceof Error ? e.message : String(e)}`;
        }
      };

      dlg.showModal();
      cancel.focus();
    });
  }

  function shouldPrompt(store, ctx) {
    const prev = store[keyOf(ctx)];
    if (!prev || typeof prev.at !== "number") return true;
    const age = Date.now() - prev.at;
    if (prev.compacted) return age > COMPACT_WAIT_MS;
    if (age > DISMISS_MS) return true;
    return Number.isFinite(prev.percent) && ctx.percent >= prev.percent + 10;
  }

  window.sadboxAgentContext = function (opts = {}) {
    const fixedId = typeof opts.projectId === "string" && opts.projectId ? opts.projectId : null;
    if (!fixedId && !opts.auto && location.pathname !== "/") return;
    let checking = false;
    let timer = null;
    let promptedKey = null;

    const projectIdNow = () => {
      if (fixedId) return fixedId;
      const m = /^#project\/([\w-]+)/.exec(location.hash);
      return m ? m[1] : null;
    };

    async function check() {
      if (checking || document.visibilityState === "hidden") return;
      const pid = projectIdNow();
      if (!pid) return;
      checking = true;
      try {
        const r = await fetch(`/api/projects/${encodeURIComponent(pid)}/agent-context`, {
          headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) return;
        const data = await r.json();
        if (!data || !data.running) return;
        const threshold = Number(data.threshold) || 70;
        const sessions = Array.isArray(data.sessions) ? data.sessions : [];
        const store = readDismissed(pid);
        // Once a conversation drops back below the line, a later crossing
        // prompts afresh even if it was cancelled earlier.
        let changed = false;
        for (const s of sessions) {
          if (s && s.percent <= threshold && store[keyOf(s)]) { delete store[keyOf(s)]; changed = true; }
        }
        if (changed) writeDismissed(pid, store);
        const next = sessions
          .filter((s) => s && s.active && typeof s.percent === "number" && s.percent > threshold)
          .sort((a, b) => b.percent - a.percent)
          .find((s) => shouldPrompt(store, s));
        if (!next) return;
        // Avoid opening the same prompt twice if a poll overlaps a render.
        const key = `${pid}:${keyOf(next)}`;
        if (promptedKey === key) return;
        promptedKey = key;
        await openPrompt(pid, next);
        promptedKey = null;
      } catch {
        // a stopped VM, a reloading supervisor or an old backend: try again later
      } finally {
        checking = false;
      }
    }

    const schedule = () => {
      clearTimeout(timer);
      timer = null;
      check().finally(() => {
        if (timer || !projectIdNow()) return;
        timer = setTimeout(() => { timer = null; schedule(); }, POLL_MS);
      });
    };
    const wake = () => {
      if (document.visibilityState === "hidden" || !projectIdNow()) return;
      clearTimeout(timer);
      timer = null;
      schedule();
    };

    addEventListener("hashchange", () => {
      if (fixedId) return;
      promptedKey = null;
      if (!projectIdNow()) { clearTimeout(timer); timer = null; return; }
      wake();
    });
    addEventListener("visibilitychange", wake);
    addEventListener("focus", wake);
    wake();
  };

  // On the main page the project id lives in the hash; start on load.
  if (location.pathname === "/") {
    if (document.readyState === "loading") addEventListener("DOMContentLoaded", () => window.sadboxAgentContext({ auto: true }));
    else window.sadboxAgentContext({ auto: true });
  }
})();
