// The terminal upload route: one file per request, streamed to the VM's temp
// folder, with its path typed into the active tmux pane.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { config } from "../config";
import { getDriver } from "../driver";
import type { ExecInput } from "../driver/types";
import { makeProject } from "../../test/helpers";
import { startServer } from "./http";

const A = makeProject("upapi-a");
const STOPPED = makeProject("upapi-stopped", "stopped");
const driver = getDriver();

async function bytesOf(input: ExecInput): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input;
  if (input instanceof Blob) return new Uint8Array(await input.arrayBuffer());
  const reader = input.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.length) { chunks.push(value); size += value.length; }
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

let uploads: { script: string; bytes: Uint8Array }[] = [];
let execs: string[] = [];
let insertExit = 0;
const withStdin = spyOn(driver, "execWithStdin").mockImplementation(async (_ref, script, input) => {
  uploads.push({ script, bytes: await bytesOf(input) });
  return { exitCode: 0, stdout: "/tmp/sadbox-uploads/Q3 report.pdf", stderr: "" };
});
const exec = spyOn(driver, "exec").mockImplementation(async (_ref, argv) => {
  execs.push(String(argv[argv.length - 1] ?? ""));
  return { exitCode: insertExit, stdout: "", stderr: "" };
});

let server: { port?: number; stop(closeActiveConnections?: boolean): void };
let base = "", cookie = "";
beforeAll(async () => {
  config.port = 0;
  config.password = "uploads-api-test-password";
  server = startServer();
  base = `http://localhost:${server.port}`;
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ password: config.password }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
});
afterAll(() => {
  withStdin.mockRestore();
  exec.mockRestore();
  server.stop(true);
});

describe("/api/projects/:id/term/upload", () => {
  test("needs a session", async () => {
    const r = await fetch(`${base}/api/projects/${A}/term/upload?name=a.pdf`, { method: "POST", body: "x" });
    expect(r.status).toBe(401);
  });

  test("uploads one file and returns its path and insertion result", async () => {
    uploads = [];
    execs = [];
    insertExit = 0;
    const bytes = new TextEncoder().encode("%PDF-1.4 test body");
    const r = await fetch(`${base}/api/projects/${A}/term/upload?name=${encodeURIComponent("Q3 report.pdf")}`, {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/pdf" },
      body: bytes,
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      path: "/tmp/sadbox-uploads/Q3 report.pdf",
      name: "Q3 report.pdf",
      size: bytes.length,
      inserted: true,
    });
    expect(uploads).toHaveLength(1);
    expect(uploads[0].script).toContain(`name='Q3 report.pdf'`);
    expect(new TextDecoder().decode(uploads[0].bytes)).toBe("%PDF-1.4 test body");
    expect(execs.at(-1)).toContain(`tmux send-keys -t "$pane" -l -- '/tmp/sadbox-uploads/Q3 report.pdf '`);
  });

  test("a stopped VM is refused and an unknown project is 404", async () => {
    const stopped = await fetch(`${base}/api/projects/${STOPPED}/term/upload?name=a.txt`, {
      method: "POST", headers: { cookie, origin: base }, body: "x",
    });
    expect(stopped.status).toBe(409);
    const missing = await fetch(`${base}/api/projects/nope/term/upload?name=a.txt`, {
      method: "POST", headers: { cookie, origin: base }, body: "x",
    });
    expect(missing.status).toBe(404);
    const noName = await fetch(`${base}/api/projects/${A}/term/upload`, {
      method: "POST", headers: { cookie, origin: base }, body: "x",
    });
    expect(noName.status).toBe(400);
  });

  test("reports inserted:false when the terminal session is gone", async () => {
    uploads = [];
    execs = [];
    insertExit = 3;
    try {
      const r = await fetch(`${base}/api/projects/${A}/term/upload?name=${encodeURIComponent("../photo.png")}`, {
        method: "POST", headers: { cookie, origin: base }, body: "png",
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ path: "/tmp/sadbox-uploads/Q3 report.pdf", inserted: false });
      expect(uploads[0].script).toContain(`name='photo.png'`);
    } finally {
      insertExit = 0;
    }
  });
});
