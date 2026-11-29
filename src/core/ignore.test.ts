import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { loadIgnore, plainFiles } from "./ignore";

const put = (root: string, path: string, text = "x\n") => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const folder = () => mkdtempSync(join(tmpdir(), "sadbox-ignore-"));

describe("what a plain folder sends to a VM", () => {
  test("leaves out build output and .git, and honours .gitignore and .sadboxignore", () => {
    const dir = folder();
    try {
      put(dir, "src/app.ts");
      put(dir, "node_modules/pkg/index.js");
      put(dir, "dist/bundle.js");
      put(dir, "deep/node_modules/x.js");
      put(dir, ".git/config"); // a nested repository
      put(dir, "debug.log");
      put(dir, "keep.log");
      put(dir, "secret.txt");
      put(dir, ".gitignore", "*.log\n");
      put(dir, ".sadboxignore", "secret.txt\n!keep.log\n");

      const files = plainFiles(dir, loadIgnore(dir, { plain: true }));
      expect(files.sort()).toEqual([".gitignore", ".sadboxignore", "keep.log", "src/app.ts"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a repository's files are only filtered by .sadboxignore (git does the rest)", () => {
    const dir = folder();
    try {
      put(dir, "dist/app.js"); // tracked build output is the project's business
      put(dir, "skip-me.txt");
      put(dir, "src/app.ts");
      put(dir, ".sadboxignore", "skip-me.txt\n");
      const rules = loadIgnore(dir, { plain: false });
      expect(["dist/app.js", "skip-me.txt", "src/app.ts"].filter((f) => !rules.ignores(f)))
        .toEqual(["dist/app.js", "src/app.ts"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("anchored and glob patterns match like gitignore", () => {
    const dir = folder();
    try {
      put(dir, ".sadboxignore", "/top.txt\n*.tmp\nbuild/**/cache.txt\n");
      const rules = loadIgnore(dir, { plain: true });
      expect(rules.ignores("top.txt")).toBe(true);
      expect(rules.ignores("nested/top.txt")).toBe(false);
      expect(rules.ignores("a/b/x.tmp")).toBe(true);
      expect(rules.ignores("build/a/b/cache.txt")).toBe(true);
      expect(rules.ignores("build/cache.txt")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
