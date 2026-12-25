// App-built dialogs: alert, confirm and prompt without the browser's native
// dialogs. Every page loads this before its own script, so the examples below
// replace confirm(), alert() and prompt() with an awaitable modal that matches
// the rest of the UI and is keyboard/phone friendly:
//
//   if (!(await sadboxConfirm("Stop this VM?", { title: "Stop VM", confirmText: "Stop", danger: true }))) return;
//   await sadboxAlert("Saved.");
//   const answer = await sadboxPrompt("Memory in GB", { defaultValue: "4" });
//
// The dialog uses the top-layer <dialog> element, so it traps focus and sits
// above every page panel without z-index games.
(function () {
  const CSS = `
  dialog.sb-dialog {
    width: min(440px, 92vw); max-height: min(80vh, 640px); padding: 0; margin: auto;
    background: #14141c; color: #e6e6ef; border: 1px solid #2a2a3a; border-radius: 14px;
    box-shadow: 0 24px 70px #000c, 0 0 0 1px #ffffff0a inset; font: 14px/1.5 system-ui, -apple-system, sans-serif;
    overflow: hidden;
  }
  dialog.sb-dialog::backdrop { background: rgba(0, 0, 0, 0.58); backdrop-filter: blur(2px); }
  .sb-dialog form { margin: 0; display: flex; flex-direction: column; max-height: inherit; }
  .sb-dialog .sb-head { padding: 18px 20px 0; }
  .sb-dialog .sb-title { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: .1px; color: #f2f2f8; }
  .sb-dialog .sb-desc {
    margin: 8px 0 0; color: #a4a4b8; font-size: 13px; line-height: 1.55;
    white-space: pre-wrap; overflow-wrap: anywhere; overflow-y: auto; max-height: 42vh;
  }
  .sb-dialog .sb-desc:empty { display: none; }
  .sb-dialog .sb-field { display: block; margin: 14px 20px 0; color: #a4a4b8; font-size: 12px; }
  .sb-dialog .sb-field[hidden] { display: none; }
  .sb-dialog .sb-input {
    display: block; width: 100%; margin-top: 5px; padding: 8px 10px;
    background: #0b0b0f; color: #e6e6ef; border: 1px solid #2a2a3a; border-radius: 8px;
    font: 13px/1.4 system-ui, -apple-system, sans-serif; outline: none;
  }
  .sb-dialog .sb-input:focus { border-color: #5b8cff; box-shadow: 0 0 0 3px #5b8cff26; }
  .sb-dialog .sb-foot {
    display: flex; justify-content: flex-end; gap: 8px; padding: 18px 20px 20px; flex-wrap: wrap;
  }
  .sb-dialog .sb-btn {
    background: #22222e; color: #e6e6ef; border: 1px solid #2e2e40; border-radius: 8px;
    padding: 7px 14px; font: 500 13px/1.3 system-ui, -apple-system, sans-serif; cursor: pointer;
  }
  .sb-dialog .sb-btn:hover { border-color: #5b8cff; }
  .sb-dialog .sb-btn:focus-visible { outline: 2px solid #5b8cff; outline-offset: 2px; }
  .sb-dialog .sb-btn.primary { background: #5b8cff; border-color: #5b8cff; color: #fff; }
  .sb-dialog .sb-btn.primary:hover { filter: brightness(1.08); }
  .sb-dialog .sb-btn.danger { background: #e5484d; border-color: #e5484d; color: #fff; }
  .sb-dialog .sb-btn.danger:hover { background: #d13b40; border-color: #d13b40; }
  .sb-dialog .sb-btn:disabled { opacity: .55; cursor: default; }
  .sb-dialog .sb-error { margin: 8px 20px 0; color: #ff8b8b; font-size: 12px; }
  .sb-dialog .sb-error:empty { display: none; }
  @media (max-width: 480px) {
    .sb-dialog .sb-foot { flex-direction: column-reverse; }
    .sb-dialog .sb-btn { width: 100%; padding: 9px 14px; }
  }
  `;

  let styleAdded = false;
  function ensureStyle() {
    if (styleAdded) return;
    styleAdded = true;
    document.head.appendChild(Object.assign(document.createElement("style"), { textContent: CSS }));
  }

  let activeClosed = null; // promise that settles when the open dialog closes

  /**
   * Open one modal and resolve when it is answered.
   * kind: "alert" | "confirm" | "prompt"
   */
  function openDialog(kind, message, opts = {}) {
    ensureStyle();
    // One dialog at a time: a second request from a background refresh waits
    // until the open one is answered instead of stacking on top of it.
    if (activeClosed) return activeClosed.then(() => openDialog(kind, message, opts));

    const isPrompt = kind === "prompt";
    const confirmText = opts.confirmText || (kind === "confirm" ? "Confirm" : "OK");
    const cancelText = opts.cancelText || "Cancel";
    const title = opts.title ?? (kind === "alert" ? "Notice" : kind === "confirm" ? "Please confirm" : "Enter a value");
    const cancelValue = kind === "confirm" ? false : kind === "prompt" ? null : undefined;
    const confirmValue = kind === "confirm" ? true : undefined;

    return new Promise((resolve) => {
      let settled = false;
      let resolveClosed = () => {};
      activeClosed = new Promise((r) => { resolveClosed = r; });

      const dlg = document.createElement("dialog");
      dlg.className = "sb-dialog";
      dlg.setAttribute("role", kind === "alert" ? "alertdialog" : "dialog");
      dlg.setAttribute("aria-modal", "true");
      const uid = `sb-dlg-${Math.random().toString(36).slice(2, 8)}`;
      dlg.setAttribute("aria-labelledby", `${uid}-title`);
      dlg.setAttribute("aria-describedby", `${uid}-desc`);
      const form = document.createElement("form");
      form.noValidate = true;

      const head = document.createElement("div");
      head.className = "sb-head";
      const h = document.createElement("h2");
      h.className = "sb-title";
      h.id = `${uid}-title`;
      h.textContent = title;
      const desc = document.createElement("p");
      desc.className = "sb-desc";
      desc.id = `${uid}-desc`;
      desc.textContent = String(message ?? "");
      head.append(h, desc);

      const field = document.createElement("label");
      field.className = "sb-field";
      field.hidden = !isPrompt;
      const fieldText = document.createElement("span");
      fieldText.textContent = opts.inputLabel || "";
      const input = document.createElement("input");
      input.className = "sb-input";
      input.type = opts.inputType || "text";
      input.value = opts.defaultValue ?? "";
      input.placeholder = opts.placeholder || "";
      input.autocomplete = "off";
      input.spellcheck = false;
      if (opts.inputLabel) field.append(fieldText, input);
      else field.append(input);

      const error = document.createElement("div");
      error.className = "sb-error";

      const foot = document.createElement("div");
      foot.className = "sb-foot";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "sb-btn";
      cancel.textContent = cancelText;
      cancel.hidden = kind === "alert";
      const ok = document.createElement("button");
      ok.type = "submit";
      ok.className = `sb-btn primary${opts.danger ? " danger" : ""}`;
      ok.textContent = confirmText;
      foot.append(cancel, ok);

      form.append(head, field, error, foot);
      dlg.append(form);
      document.body.append(dlg);

      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (dlg.open) dlg.close();
        dlg.remove();
        activeClosed = null;
        resolveClosed();
        resolve(value);
      };

      cancel.onclick = () => finish(cancelValue);
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        if (isPrompt && opts.required && !input.value.trim()) {
          error.textContent = opts.requiredMessage || "Enter a value";
          input.focus();
          return;
        }
        finish(isPrompt ? input.value : confirmValue);
      });
      // Escape and browser back close the native dialog: treat it as Cancel.
      dlg.addEventListener("cancel", (e) => {
        e.preventDefault();
        finish(cancelValue);
      });
      dlg.addEventListener("click", (e) => {
        if (e.target === dlg) finish(cancelValue);
      });
      // Fallback if something closes the dialog without going through finish()
      dlg.addEventListener("close", () => finish(cancelValue), { once: true });

      dlg.showModal();
      if (isPrompt) {
        input.focus();
        input.select();
      } else {
        // confirmations focus the safe choice first; Enter still confirms in
        // an alert (where Cancel is hidden)
        (kind === "alert" ? ok : cancel).focus();
      }
    });
  }

  const api = {
    alert: (message, opts) => openDialog("alert", message, opts || {}),
    confirm: (message, opts) => openDialog("confirm", message, opts || {}),
    prompt: (message, opts) => openDialog("prompt", message, opts || {}),
  };
  window.sadboxAlert = api.alert;
  window.sadboxConfirm = api.confirm;
  window.sadboxPrompt = api.prompt;
  window.sadboxDialog = api;
})();
