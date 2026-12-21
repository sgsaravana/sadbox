// Files dropped into the terminal: written to a temporary folder in the VM
// and their path typed into the active tmux pane so the agent conversation can
// refer to them. The bytes stream host → guest, never held in host memory.
import { config } from "../config";
import { getDriver } from "../driver";
import { LONG_TASK_MS, type ExecInput } from "../driver/types";
import { FileError } from "./files";
import { getProject, refFor } from "./projects";

const driver = getDriver();

/** Where uploaded files land in the VM (tmpfs on Linux guests). */
export const UPLOAD_DIR = "/tmp/sadbox-uploads";
/** Largest upload accepted; Bun's default request body limit is 128 MB. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_NAME_BYTES = 180; // leaves room for a -N collision suffix under 255 bytes

const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch) > maxBytes) break;
    out += ch;
  }
  return out;
}

/** The stored file name: the client's basename, with path separators and
 *  control characters removed. Never empty, never `.`/`..`, always short
 *  enough for the guest filesystem. */
export function cleanUploadName(raw: unknown): string {
  if (typeof raw !== "string") throw new FileError("a file name is required");
  let name = raw.split(/[\\/]/).pop() ?? "";
  name = name.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!name || name === "." || name === "..") name = "file";
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && Buffer.byteLength(name.slice(dot)) <= 32 ? name.slice(dot) : "";
    const base = ext ? name.slice(0, dot) : name;
    name = clipUtf8(base, MAX_NAME_BYTES - Buffer.byteLength(ext)).replace(/[. ]+$/, "") + ext;
    if (!name || name === "." || name === "..") name = "file";
  }
  return name;
}

/** Create the uploads folder, write at a non-colliding path and print it. */
export function uploadScript(name: string): string {
  return [
    "umask 077",
    `d=${q(UPLOAD_DIR)}`,
    `mkdir -p "$d" || exit 2`,
    `name=${q(name)}`,
    'base="$name"; ext=""',
    'case "$name" in ?*.*) ext=".${name##*.}"; base="${name%.*}" ;; esac',
    'p="$d/$name"; n=1',
    'while [ -e "$p" ]; do p="$d/${base}-${n}${ext}"; n=$((n+1)); done',
    'if ! cat > "$p"; then rm -f "$p"; exit 3; fi',
    `printf '%s' "$p"`,
  ].join("\n");
}

/** Type the uploaded file's path into the active pane of the tmux session,
 *  without pressing Enter, so it sits in the conversation's input. */
export function insertScript(path: string): string {
  return [
    `pane=$(tmux display-message -p -t ${q(config.tmuxSession)} '#{pane_id}' 2>/dev/null) || exit 3`,
    '[ -n "$pane" ] || exit 3',
    `tmux send-keys -t "$pane" -l -- ${q(path + " ")} || exit 4`,
  ].join("\n");
}

export interface UploadResult {
  path: string;
  name: string;
  size: number;
  /** Whether the path was typed into the active terminal pane. */
  inserted: boolean;
}

/** Stream one uploaded file into the VM's temporary folder and insert its
 *  path into the active terminal pane. `contentLength` is the request's
 *  declared size, checked before any bytes are sent when present. */
export async function uploadToTerminal(
  projectId: string,
  rawName: unknown,
  body: ExecInput | ReadableStream<Uint8Array> | null,
  opts: { contentLength?: number; maxBytes?: number; timeoutMs?: number } = {},
): Promise<UploadResult> {
  const p = getProject(projectId);
  if (!p || p.state === "destroyed") throw new FileError("project not found", 404);
  if (p.state !== "running") throw new FileError("the VM is not running", 409);
  const name = cleanUploadName(rawName);
  const max = opts.maxBytes ?? MAX_UPLOAD_BYTES;
  const tooLarge = () => new FileError(`file is too large — the limit is ${Math.floor(max / 1024 / 1024)} MB`, 413);
  if (body == null) throw new FileError("file is required");
  if (opts.contentLength != null && opts.contentLength > max) throw tooLarge();

  let size = 0;
  let exceeded = false;
  let aborted = false;
  let input: ExecInput;
  if (body instanceof Uint8Array) {
    size = body.byteLength;
    input = body;
  } else if (body instanceof Blob) {
    size = body.size;
    input = body;
  } else if (body instanceof ReadableStream) {
    const reader = body.getReader();
    input = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let chunk: { done: boolean; value?: Uint8Array };
        try { chunk = await reader.read(); }
        catch { aborted = true; controller.close(); return; }
        if (chunk.done || !chunk.value) { controller.close(); return; }
        size += chunk.value.byteLength;
        if (size > max) {
          exceeded = true;
          await reader.cancel().catch(() => {});
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      },
      cancel(reason) { return reader.cancel(reason).catch(() => {}); },
    });
  } else {
    throw new FileError("file is required");
  }

  if (body instanceof Uint8Array || body instanceof Blob) {
    if (size > max) throw tooLarge();
  }

  const ref = refFor(p.name);
  let r;
  try {
    r = await driver.execWithStdin(ref, uploadScript(name), input, { timeoutMs: opts.timeoutMs ?? LONG_TASK_MS });
  } catch (e) {
    throw new FileError(`could not upload the file: ${e instanceof Error ? e.message : String(e)}`, 502);
  }
  if (r.exitCode === 2) throw new FileError("could not create the uploads folder in the VM", 502);
  if (r.exitCode === 3) throw new FileError(`could not write the file: ${r.stderr.trim() || "the VM did not accept the upload"}`, 502);
  if (r.exitCode !== 0) throw new FileError(`could not upload the file: ${r.stderr.trim() || "is the VM running?"}`, 502);
  const path = r.stdout.trim();
  if (!path || !path.startsWith(`${UPLOAD_DIR}/`)) throw new FileError("the VM did not report where the file was written", 502);

  if (exceeded || aborted) {
    await driver.exec(ref, ["rm", "-f", "--", path]).catch(() => {});
    if (exceeded) throw tooLarge();
    throw new FileError("upload interrupted", 400);
  }

  const ins = await driver.exec(ref, ["sh", "-c", insertScript(path)], { timeoutMs: 10_000 }).catch(() => null);
  return {
    path,
    name: path.slice(UPLOAD_DIR.length + 1),
    size,
    inserted: ins?.exitCode === 0,
  };
}

