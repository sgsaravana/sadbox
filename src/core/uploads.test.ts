// Terminal uploads: stream bytes into /tmp/sadbox-uploads in the VM, uniquely
// named, then type the path into the active tmux pane.
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDriver } from "../driver";
import type { ExecInput } from "../driver/types";
import { makeProject } from "../../test/helpers";
import { FileError } from "./files";
import { cleanUploadName, insertScript, UPLOAD_DIR, uploadScript, uploadToTerminal } from "./uploads";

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

describe("cleanUploadName", () => {
  test("keeps the client's basename and removes path and control characters", () => {
    expect(cleanUploadName("dir/sub/My Report (final).pdf")).toBe("My Report (final).pdf");
    expect(cleanUploadName("C:\\Users\\me\\photo.png")).toBe("photo.png");
    expect(cleanUploadName("a\nb\tc.md")).toBe("abc.md");
    expect(cleanUploadName("  notes.md  ")).toBe("notes.md");
  });

  test("never yields an empty or dot name", () => {
    expect(cleanUploadName("")).toBe("file");
    expect(cleanUploadName("../..")).toBe("file");
    expect(cleanUploadName(".")).toBe("file");
    expect(() => cleanUploadName(undefined)).toThrow(/file name is required/);
  });

  test("clips long names by UTF-8 bytes while keeping the extension", () => {
    const long = "é".repeat(200) + ".pdf";
    const name = cleanUploadName(long);
    expect(name.endsWith(".pdf")).toBe(true);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(180);
  });
});

describe("upload scripts", () => {
  test("writes at a non-colliding path and preserves the bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "sbup-"));
    try {
      const target = join(dir, "uploads");
      const script = uploadScript("My report (final).pdf").replace(`d='${UPLOAD_DIR}'`, `d='${target}'`);
      const first = Bun.spawnSync(["sh", "-c", script], { stdin: Buffer.from("first bytes") });
      expect(first.exitCode).toBe(0);
      const p1 = first.stdout.toString();
      expect(p1).toBe(join(target, "My report (final).pdf"));
      expect(readFileSync(p1, "utf8")).toBe("first bytes");

      const second = Bun.spawnSync(["sh", "-c", script], { stdin: Buffer.from("second") });
      expect(second.exitCode).toBe(0);
      const p2 = second.stdout.toString();
      expect(p2).toBe(join(target, "My report (final)-1.pdf"));
      expect(readFileSync(p2, "utf8")).toBe("second");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("types the path and a trailing space into the active pane without Enter", () => {
    const script = insertScript("/tmp/sadbox-uploads/a b.pdf");
    expect(script).toContain("tmux display-message -p -t 'main' '#{pane_id}'");
    expect(script).toContain(`tmux send-keys -t "$pane" -l -- '/tmp/sadbox-uploads/a b.pdf '`);
    expect(script).not.toContain("Enter");
  });
});

describe("uploadToTerminal", () => {
  test("streams the body into the VM and inserts the returned path into the terminal", async () => {
    const p = makeProject("up-core-ok");
    const enc = new TextEncoder();
    const inputBytes = enc.encode("hello upload");
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(enc.encode("hello ")); c.enqueue(enc.encode("upload")); c.close(); },
    });

    const uploads: { script: string; bytes: Uint8Array }[] = [];
    const withStdin = spyOn(driver, "execWithStdin").mockImplementation(async (_ref, script, input) => {
      uploads.push({ script, bytes: await bytesOf(input) });
      return { exitCode: 0, stdout: `${UPLOAD_DIR}/report.pdf`, stderr: "" };
    });
    const execs: string[] = [];
    const exec = spyOn(driver, "exec").mockImplementation(async (_ref, argv) => {
      execs.push(String(argv[argv.length - 1] ?? ""));
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    try {
      const r = await uploadToTerminal(p, "report.pdf", body);
      expect(r).toEqual({ path: `${UPLOAD_DIR}/report.pdf`, name: "report.pdf", size: inputBytes.length, inserted: true });
      expect(uploads).toHaveLength(1);
      expect(uploads[0].script).toContain(`d='${UPLOAD_DIR}'`);
      expect(new TextDecoder().decode(uploads[0].bytes)).toBe("hello upload");
      expect(execs).toHaveLength(1);
      expect(execs[0]).toContain(`tmux send-keys -t "$pane" -l -- '${UPLOAD_DIR}/report.pdf '`);
    } finally {
      withStdin.mockRestore();
      exec.mockRestore();
    }
  });

  test("the upload still succeeds when there is no terminal session to insert into", async () => {
    const p = makeProject("up-core-nopane");
    const withStdin = spyOn(driver, "execWithStdin").mockResolvedValue({
      exitCode: 0, stdout: `${UPLOAD_DIR}/logo.png`, stderr: "",
    });
    const exec = spyOn(driver, "exec").mockResolvedValue({ exitCode: 3, stdout: "", stderr: "" });
    try {
      const r = await uploadToTerminal(p, "logo.png", new Uint8Array([1, 2, 3]));
      expect(r).toEqual({ path: `${UPLOAD_DIR}/logo.png`, name: "logo.png", size: 3, inserted: false });
    } finally {
      withStdin.mockRestore();
      exec.mockRestore();
    }
  });

  test("refuses missing names, missing bodies, stopped VMs and oversize uploads", async () => {
    const running = makeProject("up-core-bad");
    const stopped = makeProject("up-core-stopped", "stopped");
    const withStdin = spyOn(driver, "execWithStdin").mockImplementation(async (_ref, _script, input) => {
      await bytesOf(input);
      return { exitCode: 0, stdout: `${UPLOAD_DIR}/big.bin`, stderr: "" };
    });
    const exec = spyOn(driver, "exec").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const fail = async (promise: Promise<unknown>) => {
      try { await promise; return null; } catch (e) { return e as FileError; }
    };
    try {
      expect((await fail(uploadToTerminal("no-such-project", "a.txt", new Uint8Array())))?.status).toBe(404);
      expect((await fail(uploadToTerminal(stopped, "a.txt", new Uint8Array())))?.status).toBe(409);
      expect((await fail(uploadToTerminal(running, "", null)))?.status).toBe(400);
      expect((await fail(uploadToTerminal(running, "a.txt", null)))?.status).toBe(400);
      expect((await fail(uploadToTerminal(running, "a.txt", new Uint8Array(5), { maxBytes: 4 })))?.status).toBe(413);
      expect((await fail(uploadToTerminal(running, "a.txt", new Uint8Array(1), { contentLength: 5, maxBytes: 4 })))?.status).toBe(413);
      expect(withStdin).not.toHaveBeenCalled();

      const over = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.enqueue(new Uint8Array([4, 5, 6])); c.close(); },
      });
      const e = await fail(uploadToTerminal(running, "big.bin", over, { maxBytes: 4 }));
      expect(e?.status).toBe(413);
      expect(e?.message).toMatch(/too large/);
      expect(exec).toHaveBeenCalledWith(expect.any(String), ["rm", "-f", "--", `${UPLOAD_DIR}/big.bin`]);
    } finally {
      withStdin.mockRestore();
      exec.mockRestore();
    }
  });

  test("removes the partial file when the client cancels mid-upload", async () => {
    const p = makeProject("up-core-cancel");
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array([1, 2])); },
      pull(c) { c.error(new Error("client went away")); },
    });
    const withStdin = spyOn(driver, "execWithStdin").mockImplementation(async (_ref, _script, input) => {
      await bytesOf(input);
      return { exitCode: 0, stdout: `${UPLOAD_DIR}/partial.bin`, stderr: "" };
    });
    const exec = spyOn(driver, "exec").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    try {
      let thrown: unknown;
      try { await uploadToTerminal(p, "partial.bin", body); } catch (e) { thrown = e; }
      const failure = thrown instanceof FileError ? thrown : null;
      expect(failure).not.toBeNull();
      expect(failure?.message).toMatch(/interrupted/);
      expect(exec).toHaveBeenCalledWith(expect.any(String), ["rm", "-f", "--", `${UPLOAD_DIR}/partial.bin`]);
    } finally {
      withStdin.mockRestore();
      exec.mockRestore();
    }
  });
});
