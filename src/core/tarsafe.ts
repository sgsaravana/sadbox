// Reading tar metadata without trusting the archive. Backups are created from a
// VM's workdir, but restore must reject an archive that would write outside that
// workdir (absolute names, `..`, escaping symlinks/hard links, special files)
// before extraction. GNU and BSD tar both write standard 512-byte headers, with
// GNU long-name records or pax metadata for names that do not fit.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const BLOCK = 512;
const MAX_META = 1 << 20; // pax / GNU long-name payload cap

export type TarKind = "file" | "dir" | "symlink" | "hardlink" | "other";

export interface TarEntry {
  name: string;
  type: TarKind;
  linkname: string;
  size: number;
}

const text = (buf: Buffer, start: number, len: number) => {
  const end = buf.indexOf(0, start);
  const stop = end >= 0 && end < start + len ? end : start + len;
  return buf.subarray(start, stop).toString("utf8").replace(/\s+$/, "");
};

const octal = (buf: Buffer, start: number, len: number): number | null => {
  const s = text(buf, start, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) return null;
  const n = parseInt(s, 8);
  return Number.isSafeInteger(n) ? n : null;
};

function headerSize(buf: Buffer): number | null {
  const first = buf[124];
  if (first & 0x80) {
    if (first !== 0x80) return null; // negative or unsupported base-256
    let n = 0;
    for (let i = 1; i < 12; i++) {
      if (n > (Number.MAX_SAFE_INTEGER - buf[124 + i]) / 256) return null;
      n = n * 256 + buf[124 + i];
    }
    return n;
  }
  return octal(buf, 124, 12);
}

function checksumOk(buf: Buffer): boolean {
  const stored = octal(buf, 148, 8);
  if (stored === null) return false;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : buf[i];
  return sum === stored;
}

function readAt(fd: number, size: number, length: number, position: number): Buffer | null {
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_META) return null;
  if (position < 0 || position > size || length > size - position) return null;
  const out = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, out, got, length - got, position + got);
    if (n <= 0) return null;
    got += n;
  }
  return out;
}

function parsePax(buf: Buffer): Record<string, string> | null {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < buf.length) {
    while (i < buf.length && buf[i] === 0) i++;
    if (i >= buf.length) break;
    const sp = buf.indexOf(0x20, i);
    if (sp < 0) return null;
    const len = Number(buf.subarray(i, sp).toString("ascii"));
    if (!Number.isInteger(len) || len <= 0 || i + len > buf.length) return null;
    const rec = buf.subarray(sp + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

const kindOf = (flag: string): TarKind => {
  if (flag === "0" || flag === "\0") return "file";
  if (flag === "5") return "dir";
  if (flag === "2") return "symlink";
  if (flag === "1") return "hardlink";
  return "other";
};

/** Every entry in a tar, or null when it cannot be read as a valid archive. */
export function readTar(file: string): TarEntry[] | null {
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return null; }
  try {
    const total = fstatSync(fd).size;
    const entries: TarEntry[] = [];
    let offset = 0;
    let longName: string | null = null;
    let longLink: string | null = null;
    let nextPax: Record<string, string> = {};
    const globalPax: Record<string, string> = {};
    while (offset + BLOCK <= total) {
      const h = readAt(fd, total, BLOCK, offset);
      if (!h) return null;
      if (h.every((b) => b === 0)) return entries;
      if (!checksumOk(h)) return null;
      const size = headerSize(h);
      if (size === null) return null;
      const payloadAt = offset + BLOCK;
      const flag = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
      if (flag === "x" || flag === "g" || flag === "L" || flag === "K") {
        const payload = readAt(fd, total, size, payloadAt);
        if (!payload) return null;
        if (flag === "x" || flag === "g") {
          const pax = parsePax(payload);
          if (!pax) return null;
          if (Object.keys(pax).some((k) => k.startsWith("GNU.sparse."))) return null;
          if (flag === "x") nextPax = { ...nextPax, ...pax };
          else Object.assign(globalPax, pax);
        } else {
          const value = payload.toString("utf8").replace(/\0+$/, "");
          if (flag === "L") longName = value;
          else longLink = value;
        }
        const padded = Math.ceil(size / BLOCK) * BLOCK;
        if (!Number.isSafeInteger(padded) || payloadAt + padded > total) return null;
        offset = payloadAt + padded;
        continue;
      }
      let name = text(h, 0, 100);
      const prefix = text(h, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
      let linkname = text(h, 157, 100);
      const pax = { ...globalPax, ...nextPax };
      if (longName !== null) name = longName;
      if (longLink !== null) linkname = longLink;
      if (pax.path !== undefined) name = pax.path;
      if (pax.linkpath !== undefined) linkname = pax.linkpath;
      let entrySize = size;
      if (pax.size !== undefined) {
        const n = Number(pax.size);
        if (!Number.isSafeInteger(n) || n < 0) return null;
        entrySize = n;
      }
      const entryPadded = Math.ceil(entrySize / BLOCK) * BLOCK;
      if (!Number.isSafeInteger(entryPadded) || payloadAt + entryPadded > total) return null;
      entries.push({ name, type: kindOf(flag), linkname, size: entrySize });
      longName = null;
      longLink = null;
      nextPax = {};
      offset = payloadAt + entryPadded;
    }
    return null; // no end-of-archive marker: a torn tar
  } finally {
    try { closeSync(fd); } catch {}
  }
}

function pathParts(raw: string): string[] | null {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return null;
  const out: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return null; // an entry name may never go up
    out.push(part);
  }
  return out;
}

/** Resolve a link target relative to its directory; null if it leaves the root. */
function targetParts(base: string[], raw: string): string[] | null {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return null;
  const out = [...base];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out;
}

/** Throw when this archive could write outside the workdir or create special
 *  files. Callers extract with ownership/permission bits ignored as well. */
export function assertSafeRestore(entries: TarEntry[]): void {
  const symlinks = new Set<string>();
  const underSymlink = (path: string) => {
    for (const link of symlinks) if (path === link || path.startsWith(`${link}/`)) return true;
    return false;
  };
  for (const e of entries) {
    const parts = pathParts(e.name);
    if (!parts) throw new Error(`the backup contains an unsafe path: ${JSON.stringify(e.name)}`);
    if (!parts.length) continue; // "." — the archive root itself
    const path = parts.join("/");
    if (underSymlink(path)) throw new Error(`the backup writes through a symlink: ${path}`);
    if (e.type === "file" || e.type === "dir") continue;
    if (e.type === "symlink") {
      const target = targetParts(parts.slice(0, -1), e.linkname);
      if (!target) throw new Error(`the backup contains a symlink that escapes the workdir: ${path} → ${e.linkname}`);
      symlinks.add(path);
      continue;
    }
    if (e.type === "hardlink") {
      const target = targetParts([], e.linkname);
      if (!target || !target.length) throw new Error(`the backup contains an unsafe hard link: ${path} → ${e.linkname}`);
      const targetPath = target.join("/");
      if (underSymlink(targetPath)) throw new Error(`the backup hard-links through a symlink: ${path}`);
      continue;
    }
    throw new Error(`the backup contains an unsupported entry type: ${path}`);
  }
}
