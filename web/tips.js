// App-drawn tooltips for every page.
// Browsers draw their own box for a `title` attribute (and wait about a
// second). Move each title to `data-tip` and delete it, then show a fixed
// bubble instead: it never waits, cannot be clipped by a scrolling panel, and
// looks the same as the tooltips the app already draws from `data-tip`.
//
// Elements handled elsewhere are left alone:
//   - `.has-tip` (the path and backup tooltips in style.css)
//   - the sidebar rail controls (the #nav-tip bubble in app.js)
// Disabled buttons get the same bubble from CSS, since pointer events do not
// reliably reach a disabled control.
(() => {
  const ATTR = "data-tip";
  let tip = null;
  let active = null;
  let pinned = null;

  function makeTip() {
    if (tip) return tip;
    tip = document.createElement("div");
    tip.className = "app-tip";
    tip.id = "app-tip";
    tip.setAttribute("role", "tooltip");
    tip.hidden = true;

    // Injected so the editor and terminal pages (which do not load
    // style.css) get the same bubble as the main app.
    const style = document.createElement("style");
    style.textContent = `
      .app-tip {
        position: fixed; z-index: 90; pointer-events: none;
        max-width: min(360px, calc(100vw - 24px));
        padding: 7px 10px; border: 1px solid var(--border, #262636);
        border-radius: 7px; background: #15151f; color: var(--text, #e6e6ef);
        font: 12px/1.4 system-ui; text-align: left; white-space: pre-line;
        overflow-wrap: anywhere; box-shadow: 0 10px 28px #000a;
      }
      /* disabled controls do not get pointer events; CSS can still show it */
      button:disabled[data-tip] { position: relative; }
      button:disabled[data-tip]:hover::after {
        content: attr(data-tip);
        position: absolute; left: 50%; bottom: calc(100% + 8px);
        transform: translateX(-50%); z-index: 90;
        width: max-content; max-width: min(360px, 80vw);
        padding: 7px 10px; border: 1px solid var(--border, #262636);
        border-radius: 7px; background: #15151f; color: var(--text, #e6e6ef);
        font: 12px/1.4 system-ui; text-align: left; white-space: pre-line;
        overflow-wrap: anywhere; box-shadow: 0 10px 28px #000a;
        pointer-events: none;
      }
      /* a grouped menu explains itself: its own bubble would cover the items */
      .menu-wrap button:disabled[data-tip]:hover::after { display: none; }
    `;
    document.head.appendChild(style);
    document.body.appendChild(tip);
    return tip;
  }

  // Keep an accessible name when a tooltip was the only label (icon buttons
  // and very short button text); text on a normal button stays the label.
  function label(el) {
    const text = el.getAttribute(ATTR);
    if (!text) return;
    const ours = el.getAttribute("data-tip-label") === "1";
    if (el.getAttribute("aria-label") && !ours) return;
    let want = false;
    if (el.matches("select")) want = true;
    else if (el.matches("button, a")) {
      const visible = (el.textContent || "").trim();
      want = !/[a-z0-9]/i.test(visible) || visible.length <= 4;
    }
    if (want) {
      el.setAttribute("aria-label", text);
      el.setAttribute("data-tip-label", "1");
    } else if (ours) {
      el.removeAttribute("aria-label");
      el.removeAttribute("data-tip-label");
    }
  }

  function adopt(el) {
    const title = el.getAttribute("title");
    if (title !== null) {
      if (title) el.setAttribute(ATTR, title); // a title is the current tooltip
      el.removeAttribute("title");
    }
    label(el);
  }

  function adoptTree(root) {
    if (!root || (root.nodeType !== 1 && root.nodeType !== 11)) return;
    if (root.nodeType === 1) adopt(root);
    root.querySelectorAll?.("[title], [data-tip]").forEach(adopt);
  }
  adoptTree(document.documentElement);
  makeTip(); // inject the styles now, even if the first hover is a disabled button
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes") adopt(r.target);
      else for (const n of r.addedNodes) adoptTree(n);
    }
  }).observe(document.documentElement, {
    subtree: true, childList: true, attributes: true, attributeFilter: ["title"],
  });

  function hide() {
    pinned = null;
    active = null;
    if (tip) tip.hidden = true;
  }

  function show(el) {
    const text = el.getAttribute(ATTR);
    if (!text) return;
    // A fixed child of a modal dialog would otherwise sit behind the dialog.
    const host = el.closest("dialog[open]") || document.body;
    const t = makeTip();
    if (t.parentElement !== host) host.appendChild(t);
    active = el;
    t.textContent = text;
    t.hidden = false;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) { hide(); return; }
    const w = t.offsetWidth;
    const h = t.offsetHeight;
    let left = r.left + r.width / 2 - w / 2;
    let top = r.top - h - 8;
    if (top < 8) top = r.bottom + 8;
    if (top + h > innerHeight - 8) top = Math.max(8, innerHeight - h - 8);
    left = Math.max(8, Math.min(left, innerWidth - w - 8));
    t.style.left = `${Math.round(left)}px`;
    t.style.top = `${Math.round(top)}px`;
  }

  // `.has-tip` and the sidebar rail draw their own bubbles.
  function owner(target) {
    const el = target.closest?.(`[${ATTR}]`);
    if (!el) return null;
    if (el.classList.contains("has-tip")) return null;
    // A grouped menu (Sync / Power / Manage) already explains itself, item by
    // item. Its trigger's long tip lands on top of the open list (or above it,
    // where the panel clips it), so no tooltip is drawn anywhere inside one.
    if (el.closest(".menu-wrap")) return null;
    if (el.closest("#sidenav") && el.matches(".nav-item, .nav-sub, .nav-collapse")) return null;
    if (el.matches(":disabled")) return null; // CSS bubble above
    return el;
  }

  document.addEventListener("pointerover", (e) => {
    const el = owner(e.target);
    if (!el || el === active) return;
    show(el);
  });
  document.addEventListener("pointerout", (e) => {
    const el = owner(e.target);
    if (!el || el.contains(e.relatedTarget)) return;
    if (pinned === el) return; // click-opened: stays until clicked again or elsewhere
    hide();
  });
  document.addEventListener("focusin", (e) => {
    const el = owner(e.target);
    if (el) show(el);
  });
  document.addEventListener("focusout", hide);
  // A click toggles a persistent bubble on controls marked data-tip-click
  // (touch screens have no hover); any other click dismisses it.
  document.addEventListener("click", (e) => {
    const el = e.target.closest?.(`[${ATTR}][data-tip-click]`);
    if (el && !el.matches(":disabled") && !el.closest(".menu-wrap")) {
      if (pinned === el) { hide(); return; }
      show(el);
      pinned = el;
      return;
    }
    hide();
  }, true);
  addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); });
  addEventListener("scroll", hide, true);
  addEventListener("resize", hide);
})();
