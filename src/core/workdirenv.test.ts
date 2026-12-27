import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { WORKDIR_ENV_END, WORKDIR_ENV_START, workdirEnvCommand } from "./workdirenv";

const dir = mkdtempSync(join(tmpdir(), "sadbox-workdir-env-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const run = (path: string, lines: string[]) => Bun.spawnSync(["sh", "-c", workdirEnvCommand(path, lines)]);

describe("workdir .env writer", () => {
  test("adds a managed block without touching the rest of the user's file", () => {
    const file = join(dir, "app.env");
    writeFileSync(file, "# mine\nAPP=1\n");
    expect(run(file, ["TOKEN='sbx-value'"]).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(
      `# mine\nAPP=1\n${WORKDIR_ENV_START}\nTOKEN='sbx-value'\n${WORKDIR_ENV_END}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("replaces an existing managed block in place and removes it when empty", () => {
    const file = join(dir, "replace.env");
    writeFileSync(file, `A=1\n${WORKDIR_ENV_START}\nOLD='x'\n${WORKDIR_ENV_END}\nB=2\n`);
    expect(run(file, ["NEW='y'"]).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(
      `A=1\nB=2\n${WORKDIR_ENV_START}\nNEW='y'\n${WORKDIR_ENV_END}\n`);
    expect(run(file, []).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("A=1\nB=2\n");
  });

  test("does not create a .env when there are no placeholders", () => {
    const file = join(dir, "absent.env");
    expect(run(file, []).exitCode).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  test("leaves an existing .env byte-for-byte alone when no placeholders or managed block exist", () => {
    const file = join(dir, "untouched.env");
    writeFileSync(file, "A=1");
    chmodSync(file, 0o644);
    expect(run(file, []).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("A=1");
    expect(statSync(file).mode & 0o777).toBe(0o644);
  });

  test("refuses a symlinked .env instead of following it", () => {
    const target = join(dir, "target.txt");
    const link = join(dir, "link.env");
    writeFileSync(target, "keep\n");
    symlinkSync(target, link);
    expect(run(link, ["A='1'"]).exitCode).toBe(4);
    expect(readFileSync(target, "utf8")).toBe("keep\n");
  });
});
