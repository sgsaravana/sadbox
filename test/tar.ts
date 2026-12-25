// Builds small tar archives for restore-safety tests. Header fields follow the
// ustar layout, so the result is readable by GNU/BSD tar and tarsafe.ts alike.
export interface TestTarEntry {
  name: string;
  data?: string | Buffer;
  type?: "file" | "dir" | "symlink" | "hardlink" | "fifo";
  linkname?: string;
  /** Override the ustar size field (for PAX size tests). */
  headerSize?: number;
  /** Emit a PAX extended header before this entry. */
  pax?: Record<string, string>;
}

function putOctal(buf: Buffer, offset: number, len: number, value: number): void {
  buf.write(`${value.toString(8).padStart(len - 1, "0")}\0`, offset, len, "ascii");
}

function header(name: string, typeFlag: number, linkname: string, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  putOctal(h, 100, 8, 0o644);
  putOctal(h, 108, 8, 0);
  putOctal(h, 116, 8, 0);
  putOctal(h, 124, 12, size);
  putOctal(h, 136, 12, 0);
  h[156] = typeFlag;
  if (linkname) h.write(linkname, 157, 100, "utf8");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return h;
}

function paxRecord(key: string, value: string): string {
  const body = `${key}=${value}\n`;
  let len = body.length + 2;
  while (String(len).length + 1 + body.length !== len) len = String(len).length + 1 + body.length;
  return `${len} ${body}`;
}

export function buildTar(entries: TestTarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  let paxNo = 0;
  for (const e of entries) {
    if (e.pax) {
      const payload = Buffer.from(Object.entries(e.pax).map(([k, v]) => paxRecord(k, v)).join(""), "utf8");
      blocks.push(header(`PaxHeaders/${paxNo++}`, 0x78, "", payload.length), payload);
      const pad = (512 - (payload.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
    const data = e.data === undefined ? Buffer.alloc(0) : Buffer.from(e.data);
    const typeFlag = e.type === "dir" ? 0x35
      : e.type === "symlink" ? 0x32
      : e.type === "hardlink" ? 0x31
      : e.type === "fifo" ? 0x36
      : 0x30;
    blocks.push(header(e.name, typeFlag, e.linkname ?? "", e.headerSize ?? data.length));
    if (data.length) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
