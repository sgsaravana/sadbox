import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { shellHookBlock, shellHookScript } from "./shellhooks";

const dir = mkdtempSync(join(tmpdir(), "sadbox-shellhooks-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

describe("shell env refresh hook", () => {
  test("installs once and reloads env and proxy files at the next prompt", () => {
    const home = join(dir, "home");
    mkdirSync(join(home, ".sadbox"), { recursive: true });
    const env = join(home, ".sadbox/env");
    const names = join(home, ".sadbox/env.names");
    const net = join(home, ".sadbox/net.env");
    writeFileSync(env, "A='one'\nB='two'\n");
    writeFileSync(names, "A\nB\n");
    writeFileSync(net, "export PROXY='p1'\n");
    writeFileSync(join(home, ".bashrc"), "# user rc\n");
    writeFileSync(join(home, ".profile"), "# user profile\n");

    const install = Bun.spawnSync(["sh", "-c", shellHookScript(home)]);
    expect(install.exitCode).toBe(0);
    Bun.spawnSync(["sh", "-c", shellHookScript(home)]); // idempotent
    expect(readFileSync(join(home, ".bashrc"), "utf8").split("sadbox env refresh").length).toBe(3);
    expect(readFileSync(join(home, ".bashrc"), "utf8")).toContain(shellHookBlock(home));

    const run = Bun.spawnSync(["bash", "-c",
      `. ${q(join(home, ".bashrc"))}; ` +
      `printf 'first=%s,%s,%s\\n' "$A" "$B" "$PROXY"; ` +
      `printf "A='new'\\n" > ${q(env)}; ` +
      `printf "export PROXY='p2'\\n" > ${q(net)}; ` +
      `eval "$PROMPT_COMMAND"; ` +
      `printf 'second=%s,%s,%s\\n' "$A" "\${B:-unset}" "$PROXY"`,
    ]);
    expect(run.exitCode).toBe(0);
    const out = run.stdout.toString();
    expect(out).toContain("first=one,two,p1");
    expect(out).toContain("second=new,unset,p2");
  });
});
