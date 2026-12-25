// Builds small tar archives for restore-safety tests. Header fields follow the
// ustar layout, so the result is readable by GNU/BSD tar and tarsafe.ts alike.
export interface TestTarEntry {
  name: string;
  data?: string | Buffer;
  type?: "file" | "dir" | "symlink" | "hardlink" | "fifo";
  linkname?: string;
}

function putOctal(buf: Buffer, offset: number, len: number, value: number): void {
  buf.write(`${value.toString(8).padStart(len - 1, "0")}\0`, offset, len, "ascii");
}

export function buildTar(entries: TestTarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = e.data === undefined ? Buffer.alloc(0) : Buffer.from(e.data);
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100, "utf8");
    putOctal(h, 100, 8, 0o644);
    putOctal(h, 108, 8, 0);
    putOctal(h, 116, 8, 0);
    putOctal(h, 124, 12, data.length);
    putOctal(h, 136, 12, 0);
    h[156] = e.type === "dir" ? 0x35
      : e.type === "symlink" ? 0x32
      : e.type === "hardlink" ? 0x31
      : e.type === "fifo" ? 0x36
      : 0x30;
    if (e.linkname) h.write(e.linkname, 157, 100, "utf8");
    h.write("ustar\0", 257, 6, "ascii");
    h.write("00", 263, 2, "ascii");
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(h);
    if (data.length) blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
