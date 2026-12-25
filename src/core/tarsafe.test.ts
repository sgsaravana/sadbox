import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { assertSafeRestore, readTar } from "./tarsafe";
import { buildTar, type TestTarEntry } from "../../test/tar";

function archive(entries: TestTarEntry[]): string {
  const dir = mkdtempSync(join(tmpdir(), "sadbox-tar-test-"));
  const file = join(dir, "test.tar");
  writeFileSync(file, buildTar(entries));
  return file;
}

function inspect(entries: TestTarEntry[]) {
  const file = archive(entries);
  try {
    const parsed = readTar(file);
    expect(parsed).not.toBeNull();
    return parsed!;
  } finally { rmSync(dirname(file), { recursive: true, force: true }); }
}

describe("reading tar metadata", () => {
  test("reads files, directories and links", () => {
    const entries = inspect([
      { name: "./", type: "dir" },
      { name: "./src/app.ts", data: "export const x = 1;\n" },
      { name: "./link", type: "symlink", linkname: "src/app.ts" },
      { name: "./hard", type: "hardlink", linkname: "./src/app.ts" },
    ]);
    expect(entries.map((e) => [e.name, e.type, e.linkname])).toEqual([
      ["./", "dir", ""],
      ["./src/app.ts", "file", ""],
      ["./link", "symlink", "src/app.ts"],
      ["./hard", "hardlink", "./src/app.ts"],
    ]);
  });

  test("a torn or corrupt archive is rejected", () => {
    const file = archive([{ name: "a.txt", data: "hello" }]);
    try {
      const good = readTar(file);
      expect(good).toHaveLength(1);
      writeFileSync(file, Buffer.from(buildTar([{ name: "a.txt", data: "hello" }])).subarray(0, 700));
      expect(readTar(file)).toBeNull();
    } finally { rmSync(dirname(file), { recursive: true, force: true }); }
  });
});

describe("restore safety", () => {
  test("accepts ordinary files, directories and links that stay inside the workdir", () => {
    const entries = inspect([
      { name: "./", type: "dir" },
      { name: "./src", type: "dir" },
      { name: "./src/app.ts", data: "x" },
      { name: "./src/link", type: "symlink", linkname: "app.ts" },
      { name: "./up", type: "symlink", linkname: "src/../src/app.ts" },
      { name: "./hard", type: "hardlink", linkname: "src/app.ts" },
    ]);
    expect(() => assertSafeRestore(entries)).not.toThrow();
  });

  test("rejects absolute names, parent traversal and Windows drive paths", () => {
    for (const name of ["/etc/passwd", "../escape", "a/../../escape", "C:\\Windows\\system32\\x"]) {
      const entries = inspect([{ name, data: "x" }]);
      expect(() => assertSafeRestore(entries)).toThrow(/unsafe path/);
    }
  });

  test("rejects symlinks and hard links that escape, and writing through a symlink", () => {
    for (const link of ["/etc", "../../outside", "C:\\outside"]) {
      const entries = inspect([{ name: "link", type: "symlink", linkname: link }]);
      expect(() => assertSafeRestore(entries)).toThrow(/symlink that escapes/);
    }
    const through = inspect([
      { name: "dir", type: "dir" },
      { name: "dir/link", type: "symlink", linkname: "inside" },
      { name: "dir/link/pwned", data: "x" },
    ]);
    expect(() => assertSafeRestore(through)).toThrow(/through a symlink/);
    for (const linkname of ["/etc/passwd", "../outside"]) {
      const entries = inspect([{ name: "hard", type: "hardlink", linkname }]);
      expect(() => assertSafeRestore(entries)).toThrow(/unsafe hard link/);
    }
  });

  test("rejects special files", () => {
    const entries = inspect([{ name: "pipe", type: "fifo" }]);
    expect(() => assertSafeRestore(entries)).toThrow(/unsupported entry type/);
  });

  test("a PAX size overrides the header size when finding the next entry", () => {
    const entries = inspect([
      { name: "ok.txt", pax: { size: "0" }, headerSize: 512 },
      { name: "hidden", type: "fifo" },
    ]);
    expect(entries.map((e) => [e.name, e.type])).toEqual([["ok.txt", "file"], ["hidden", "other"]]);
    expect(() => assertSafeRestore(entries)).toThrow(/unsupported entry type/);
  });

  test("sparse PAX metadata is refused", () => {
    const file = archive([{
      name: "sparse",
      pax: { "GNU.sparse.major": "1", "GNU.sparse.minor": "0" },
      data: "x",
    }]);
    try {
      expect(readTar(file)).toBeNull();
    } finally { rmSync(join(file, ".."), { recursive: true, force: true }); }
  });
});
