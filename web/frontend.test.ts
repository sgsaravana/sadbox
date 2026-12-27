// Small DOM smoke harness for the browser pages: project creation, routing,
// settings tabs and the editor's Save button. It runs the real page scripts in
// happy-dom with a stubbed fetch — enough to catch undefined handlers and broken
// wiring without a browser.
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import type { Window as HappyWindow } from "happy-dom";

// Loaded in beforeAll: happy-dom's module-level setup must not race Bun's test
// file loader when many test files start together.
let Window: new (options?: { url?: string }) => HappyWindow;
beforeAll(async () => { ({ Window } = await import("happy-dom")); });

const WEB = import.meta.dir;
const html = (name: string) => readFileSync(join(WEB, name), "utf8").replace(/<script[\s\S]*?<\/script>/gi, "");
const script = (name: string) => [...readFileSync(join(WEB, name), "utf8").matchAll(/<script>([\s\S]*?)<\/script>/gi)]
  .map((m) => m[1]).join("\n");

type FakeResponse = { ok: boolean; status: number; statusText: string; json: () => Promise<unknown>; text: () => Promise<string> };
const reply = (body: unknown, status = 200): FakeResponse => ({
  ok: status >= 200 && status < 300, status, statusText: "",
  json: async () => body, text: async () => JSON.stringify(body),
});

function put(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: true, configurable: true });
}

async function flush(rounds = 50): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

async function until(check: () => boolean, rounds = 200): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (check()) return;
    await Promise.resolve();
  }
  throw new Error("the page did not reach the expected state");
}

function page(name: string, url: string): HappyWindow {
  const w = new Window({ url });
  w.document.write(`<!doctype html>${html(name)}`);
  put(w, "sadboxAlert", async () => {});
  put(w, "sadboxConfirm", async () => true);
  put(w, "sadboxPrompt", async () => "");
  put(w, "sadboxNetAsks", () => {});
  put(w, "sadboxVmWarn", () => {});
  put(w, "sadboxAgentContext", () => {});
  put(w, "sadboxNotifications", {
    permission: () => "default", requestPermission: async () => "default",
    configChanged: () => {}, testNotification: async () => true, playChime: () => {},
  });
  put(w, "EventSource", class {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    close() {}
  });
  return w;
}

describe("the dashboard", () => {
  test("creating a project closes the form and records the project", async () => {
    const w = page("index.html", "http://localhost/");
    const loc = { hash: "#projects", pathname: "/", search: "", href: "http://localhost/" };
    put(w, "location", loc);
    put(w, "scrollTo", () => {});
    put(w, "matchMedia", () => ({ matches: false }));
    put(w, "CSS", { escape: (s: string) => s });
    const calls: { method: string; path: string; body?: unknown }[] = [];
    let project: unknown = null;
    put(w, "fetch", async (input: string, init?: { method?: string; body?: string }) => {
      const url = new URL(input, "http://localhost");
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname + url.search, body });
      if (url.pathname === "/api/auth/status") return reply({ enabled: false, signedIn: true });
      if (url.pathname === "/api/vault") return reply([]);
      if (url.pathname === "/api/net/pending") return reply({});
      if (url.pathname === "/api/projects" && method === "POST") {
        project = { id: "newproj", name: body.name, state: "creating" };
        return reply(project, 201);
      }
      if (url.pathname === "/api/projects" && method === "GET") return reply(project ? [project] : []);
      if (url.pathname === "/api/toolchain") return reply({ tools: [] });
      if (url.pathname === "/api/apps") return reply({ apps: [] });
      if (url.pathname === "/api/system/status") return reply({ running: true });
      return reply({});
    });
    try {
      w.eval(readFileSync(join(WEB, "app.js"), "utf8"));
      await until(() => w.document.querySelector("#projects")?.textContent?.includes("No projects") === true);
      (w.document.querySelector("#btn-new") as HTMLElement).click();
      const form = w.document.querySelector("#create-form") as HTMLFormElement;
      await until(() => form.hidden === false);
      (form.querySelector("input[name=name]") as HTMLInputElement).value = "demo";
      (form.querySelector("input[name=srcMode][value=empty]") as HTMLInputElement).checked = true;
      form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
      await until(() => calls.some((c) => c.method === "POST" && c.path === "/api/projects"));
      await flush();
      expect(form.hidden).toBe(true);
      expect((w.document.querySelector("#cp-error") as HTMLElement).hidden).toBe(true);
      expect(loc.hash).toBe("project/newproj");
      expect(calls.find((c) => c.method === "POST" && c.path === "/api/projects")?.body).toMatchObject({ name: "demo", empty: true });
    } finally { w.close(); }
  });

  test("renders the checkpoint timeline with labels, triggers and actions", async () => {
    const w = page("index.html", "http://localhost/");
    const loc = { hash: "#projects", pathname: "/", search: "", href: "http://localhost/" };
    put(w, "location", loc);
    put(w, "scrollTo", () => {});
    put(w, "matchMedia", () => ({ matches: false }));
    put(w, "fetch", async (input: string) => {
      const path = new URL(input, "http://localhost").pathname;
      if (path === "/api/vault") return reply([]);
      if (path === "/api/projects") return reply([]);
      if (path === "/api/net/pending") return reply({});
      if (path === "/api/net/rules") return reply([]);
      if (path === "/api/toolchain") return reply({ tools: [] });
      if (path === "/api/tools/latest") return reply([]);
      if (path === "/api/auth/status") return reply({ enabled: false, signedIn: true });
      return reply({});
    });
    try {
      w.eval(readFileSync(join(WEB, "app.js"), "utf8"));
      await until(() => w.document.querySelector("#view-projects")?.hidden === false);
      const html = w.eval(`checkpointsPanelHtml({
        id: "p1", name: "demo", state: "running", backup_dir: "/tmp/backups",
        checkpoints: [
          { file: "2026-01-02T00-00-00.000Z.tar", bytes: 2048, at: "2026-01-02T00:00:00.000Z", label: "Before demo", trigger: "manual", pinned: true },
          { file: "2026-01-01T00-00-00.000Z.tar", bytes: 1024, at: "2026-01-01T00:00:00.000Z", label: null, trigger: "before-rebuild", pinned: false },
        ],
      })`);
      expect(html).toContain("Checkpoint timeline");
      expect(html).toContain("Before demo");
      expect(html).toContain("Pinned");
      expect(html).toContain("Before rebuild");
      expect(html).toContain('data-checkpoint-restore="2026-01-02T00-00-00.000Z.tar"');
      expect(html).toContain('data-checkpoint-new="p1"');
    } finally { w.close(); }
  });

  test("a project still creating disables Rebuild and says it is running", async () => {
    const w = page("index.html", "http://localhost/");
    put(w, "location", { hash: "#projects", pathname: "/", search: "", href: "http://localhost/" });
    put(w, "scrollTo", () => {});
    put(w, "matchMedia", () => ({ matches: false }));
    put(w, "fetch", async (input: string) => {
      const path = new URL(input, "http://localhost").pathname;
      if (path === "/api/vault") return reply([]);
      if (path === "/api/projects") return reply([]);
      if (path === "/api/net/pending") return reply({});
      if (path === "/api/net/rules") return reply([]);
      if (path === "/api/toolchain") return reply({ tools: [] });
      if (path === "/api/tools/latest") return reply([]);
      if (path === "/api/auth/status") return reply({ enabled: false, signedIn: true });
      return reply({});
    });
    try {
      w.eval(readFileSync(join(WEB, "app.js"), "utf8"));
      await until(() => w.document.querySelector("#view-projects")?.hidden === false);
      const creating = w.eval(`manageControl({ id: "p1", name: "demo", state: "creating", empty: false })`);
      expect(creating).toContain('disabled title="A create or rebuild is already running');
      expect(creating).toContain("already running");
      const running = w.eval(`manageControl({ id: "p1", name: "demo", state: "running", empty: false })`);
      expect(running).not.toContain('disabled title="A create or rebuild');
      expect(running).toContain("recreate the VM");
    } finally { w.close(); }
  });

  test("agents page shows shared settings and applies them", async () => {
    const w = page("index.html", "http://localhost/");
    const loc = { hash: "#projects", pathname: "/", search: "", href: "http://localhost/" };
    put(w, "location", loc);
    put(w, "scrollTo", () => {});
    put(w, "matchMedia", () => ({ matches: false }));
    let applied = false;
    put(w, "fetch", async (input: string, init?: { method?: string }) => {
      const url = new URL(input, "http://localhost");
      const path = url.pathname;
      if (path === "/api/vault") return reply([]);
      if (path === "/api/projects") return reply([]);
      if (path === "/api/net/pending") return reply({});
      if (path === "/api/net/rules") return reply([]);
      if (path === "/api/toolchain") return reply({ tools: [] });
      if (path === "/api/tools/latest") return reply([]);
      if (path === "/api/auth/status") return reply({ enabled: false, signedIn: true });
      if (path === "/api/agents" && init?.method !== "POST") return reply({
        logins: [], history: [], liveKeys: [],
        settings: [{
          tool: "claude", files: ["claude.json", "settings.json"], fromProject: "demo",
          capturedAt: "2026-01-01 00:00:00", bytes: 123,
        }],
      });
      if (path === "/api/agents/settings/apply" && init?.method === "POST") {
        applied = true;
        return reply([{ project: "demo", wrote: ["claude/settings.json"] }]);
      }
      return reply({});
    });
    try {
      w.eval(readFileSync(join(WEB, "app.js"), "utf8"));
      await until(() => w.document.querySelector("#view-projects")?.hidden === false);
      loc.hash = "#agents";
      w.dispatchEvent(new w.Event("hashchange"));
      await until(() => w.document.querySelector("#agents-settings")?.textContent?.includes("Claude Code") === true);
      expect(w.document.querySelector("#agents-settings")?.textContent).toContain("settings.json");
      expect(w.document.querySelector("#agents-settings")?.textContent).toContain("demo");
      (w.document.querySelector("#agents-settings-apply") as HTMLElement).click();
      await until(() => w.document.querySelector("#agents-settings-status")?.textContent?.includes("claude/settings.json") === true);
      expect(applied).toBe(true);
    } finally { w.close(); }
  });

  test("routing reaches Settings and its tabs work from the keyboard", async () => {
    const w = page("index.html", "http://localhost/");
    const loc = { hash: "#projects", pathname: "/", search: "", href: "http://localhost/" };
    put(w, "location", loc);
    put(w, "scrollTo", () => {});
    put(w, "matchMedia", () => ({ matches: false }));
    put(w, "fetch", async (input: string) => {
      const path = new URL(input, "http://localhost").pathname;
      if (path === "/api/vault") return reply([]);
      if (path === "/api/projects") return reply([]);
      if (path === "/api/net/pending") return reply({});
      if (path === "/api/net/rules") return reply([]);
      if (path === "/api/toolchain") return reply({ tools: [] });
      if (path === "/api/tools/latest") return reply([]);
      if (path === "/api/settings") return reply({
        defaultCpus: 2, defaultMemoryMB: 4096, defaultDiskGB: 20, projectSort: "last_used",
        restoreWorkspace: true, resumeAgents: true,
        contextCompactPercent: 70, notificationsEnabled: true, notificationSound: true, flags: [], baseTools: {},
      });
      if (path === "/api/auth/status") return reply({ enabled: false, signedIn: true });
      return reply({});
    });
    try {
      w.eval(readFileSync(join(WEB, "app.js"), "utf8"));
      await until(() => w.document.querySelector("#view-projects")?.hidden === false);
      loc.hash = "#settings";
      w.dispatchEvent(new w.Event("hashchange"));
      await until(() => w.document.querySelector("#view-settings")?.hidden === false);
      await until(() => (w.document.querySelector("input[name=projectSort]") as HTMLInputElement)?.value === "last_used");
      expect((w.document.querySelector("input[name=projectSort]") as HTMLInputElement).value).toBe("last_used");
      expect(w.document.querySelector("#projectSortLabel")?.textContent).toBe("Last used");
      const menu = w.document.querySelector("#projectSortMenu") as HTMLElement;
      (w.document.querySelector("#projectSortToggle") as HTMLElement).click();
      expect(menu.classList.contains("open")).toBe(true);
      (w.document.querySelector('[data-project-sort="created"]') as HTMLElement).click();
      expect(menu.classList.contains("open")).toBe(false);
      expect((w.document.querySelector("input[name=projectSort]") as HTMLInputElement).value).toBe("created");
      expect(w.document.querySelector("#projectSortLabel")?.textContent).toBe("Newest created");
      const tabs = [...w.document.querySelectorAll<HTMLElement>("[data-settings-tab]")];
      expect(tabs.map((t) => t.id)).toEqual([
        "settings-tab-defaults", "settings-tab-notifications", "settings-tab-features",
        "settings-tab-base-image", "settings-tab-network",
      ]);
      tabs[0].focus();
      tabs[0].dispatchEvent(new w.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(tabs[1].getAttribute("aria-selected")).toBe("true");
      expect(tabs[1].tabIndex).toBe(0);
      expect(w.document.activeElement).toBe(tabs[1]);
      expect((w.document.querySelector("#settings-panel-notifications") as HTMLElement).hidden).toBe(false);
      expect((w.document.querySelector("#settings-panel-defaults") as HTMLElement).hidden).toBe(true);
    } finally { w.close(); }
  });
});

describe("the editor", () => {
  test("a visible Save button saves the changed file", async () => {
    const w = page("editor.html", "http://localhost/editor?id=p1&name=demo");
    type Session = {
      value: string; $decorations: unknown[]; selection: {
        on: (name: string, fn: () => void) => void; getCursor: () => { row: number; column: number };
        moveCursorToPosition: () => void;
      };
      doc: { getNewLineCharacter: () => string; getAllLines: () => string[] };
      handlers: Record<string, () => void>[];
      applyEdit(next: string): void;
    };
    let current: Session | null = null;
    const makeSession = (content: string): Session => {
      let saved = content;
      const change: Array<() => void> = [];
      const s: Session = {
        value: content, $decorations: [], handlers: [],
        selection: { on: () => {}, getCursor: () => ({ row: 0, column: 0 }), moveCursorToPosition: () => {} },
        doc: { getNewLineCharacter: () => "\n", getAllLines: () => s.value.split("\n") },
        getValue: () => s.value,
        setValue: (v: string) => { s.value = v; saved = v; },
        getUndoManager: () => ({ isClean: () => s.value === saved, markClean: () => { saved = s.value; } }),
        on: (name: string, fn: () => void) => { if (name === "change") change.push(fn); },
        emit: (name: string) => { if (name === "change") for (const fn of change) fn(); },
        applyEdit: (next: string) => { s.value = next; for (const fn of change) fn(); },
        setUseWorker: () => {}, setTabSize: () => {}, setUseTabs: () => {}, setUseSoftTabs: () => {}, setMode: () => {}, setScrollTop: () => {},
        getScrollTop: () => 0, getLength: () => s.value.split("\n").length, addGutterDecoration: () => {},
        _signal: () => {}, destroy: () => {},
      } as unknown as Session;
      return s;
    };
    const editor = {
      container: { style: { lineHeight: "" } },
      renderer: { updateFontSize: () => {} },
      setSession: (s: Session) => { current = s; },
      focus: () => {}, resize: () => {}, on: () => {},
    };
    put(w, "ace", {
      config: { set: () => {} },
      require: (name: string) => name === "ace/line_widgets"
        ? { LineWidgets: class {} }
        : { getModeForPath: () => ({ name: "text", caption: "Text", mode: "ace/mode/text" }) },
      createEditSession: (content: string) => makeSession(content),
      edit: () => editor,
    });
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    put(w, "fetch", async (input: string, init?: { method?: string; body?: string }) => {
      const url = new URL(input, "http://localhost");
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ method, path: url.pathname + url.search, body });
      if (url.pathname === "/api/editor/modes") return reply(["text"]);
      if (url.pathname === "/api/projects/p1/files") return reply({ entries: [{ name: "hello.txt", type: "file" }] });
      if (url.pathname === "/api/projects/p1/files/status") return reply({ repo: false, files: {}, dirs: {}, staged: {} });
      if (url.pathname === "/api/projects/p1/files/stash") return reply({ stashes: [] });
      if (url.pathname === "/api/projects/p1/file" && method === "GET") return reply({ content: "hello", hash: "h1" });
      if (url.pathname === "/api/projects/p1/file" && method === "PUT") return reply({ hash: "h2" });
      return reply({ ok: true, inHead: false, lines: [], index: false, indexOid: null });
    });
    // The editor schedules dirty/change work with setTimeout(0); run it inline.
    put(w, "setTimeout", (fn: () => void) => { fn(); return 0; });
    put(w, "clearTimeout", () => {});
    try {
      w.eval(script("editor.html"));
      w.dispatchEvent(new w.Event("DOMContentLoaded"));
      await until(() => w.document.querySelector("#tree .row") !== null);
      (w.document.querySelector("#tree .row") as HTMLElement).dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
      await until(() => w.document.querySelector("#st-path")?.textContent === "hello.txt");
      const save = w.document.querySelector("#st-save") as HTMLButtonElement;
      expect(save.hasAttribute("aria-label")).toBe(true);
      expect(save.disabled).toBe(true);
      current!.applyEdit("hello!");
      expect(save.disabled).toBe(false);
      save.click();
      await until(() => calls.some((c) => c.method === "PUT" && c.path === "/api/projects/p1/file"));
      const putCall = calls.find((c) => c.method === "PUT" && c.path === "/api/projects/p1/file")!;
      expect(putCall.body).toMatchObject({ path: "hello.txt", content: "hello!" });
      expect(calls.some((c) => c.path.endsWith("/used"))).toBe(false);
    } finally { w.close(); }
  });
});
