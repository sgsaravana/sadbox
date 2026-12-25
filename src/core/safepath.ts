// The agent history store is written by a VM through a mount, so host reads
// must reject symlinks and paths that leave the project's store. These helpers
// are shared by the session index and the context-usage reader.
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "fs";
import { sep } from "path";

export function inside(rootReal: string, path: string): boolean {
  try {
    const real = realpathSync(path);
    return real === rootReal || real.startsWith(rootReal + sep);
  } catch { return false; }
}

export function rootRealOf(root: string): string | null {
  try { return realpathSync(root); } catch { return null; }
}

export function plainFileWithin(root: string, path: string): boolean {
  const rootReal = rootRealOf(root);
  if (!rootReal) return false;
  try { return lstatSync(path).isFile() && inside(rootReal, path); } catch { return false; }
}

export function dirWithin(root: string, dir: string): boolean {
  const rootReal = rootRealOf(root);
  if (!rootReal) return false;
  try { return lstatSync(dir).isDirectory() && inside(rootReal, dir); } catch { return false; }
}

/** Read a plain file without following a final symlink or leaving `root`.
 *  The opened descriptor is re-checked against the path after opening so a
 *  VM-side swap cannot hand us a different file. */
export function readPlainFile(root: string, path: string): Buffer | null {
  const rootReal = rootRealOf(root);
  if (!rootReal) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const lstat = lstatSync(path);
    if (!lstat.isFile() || lstat.ino !== st.ino || lstat.dev !== st.dev) return null;
    if (!inside(rootReal, path)) return null;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n <= 0) return null;
      got += n;
    }
    return buf;
  } catch {
    return null;
  } finally {
    if (fd != null) try { closeSync(fd); } catch {}
  }
}

/** First bytes of an ordinary transcript file, never following a final symlink. */
export function head(path: string, maxBytes: number): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return "";
    const buf = Buffer.alloc(maxBytes);
    const n = readSafe(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch { return ""; }
  finally { if (fd != null) try { closeSync(fd); } catch {} }
}

/** Read a slice of an ordinary transcript file, never following a final symlink. */
export function readSlice(path: string, maxBytes: number, fromEnd: boolean): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return "";
    const size = st.size;
    const len = Math.min(size, maxBytes);
    const start = fromEnd ? size - len : 0;
    const buf = Buffer.alloc(len);
    const n = readSafe(fd, buf, 0, len, start);
    return buf.subarray(0, n).toString("utf8");
  } catch { return ""; }
  finally { if (fd != null) try { closeSync(fd); } catch {} }
}

function readSafe(fd: number, buf: Buffer, offset: number, length: number, position: number): number {
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, offset + got, length - got, position + got);
    if (n <= 0) break;
    got += n;
  }
  return got;
}
