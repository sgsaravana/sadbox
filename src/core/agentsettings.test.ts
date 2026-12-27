// Shared agent settings, with the guest scripts run for real (by bun) against
// scratch home folders standing in for each VM's /home/agent.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { db } from "../db";
import { getDriver } from "../driver";
import { makeProject } from "../../test/helpers";
import {
  applyAgentSettings, captureAgentSettings, forgetAgentSettings, listAgentSettings, settingsTick,
} from "./agentsettings";

const A = { id: makeProject("as-a"), name: "proj-as-a" };
const B = { id: makeProject("as-b"), name: "proj-as-b" };
const C = { id: makeProject("as-c"), name: "proj-as-c" };
const homes: Record<string, string> = {};
const homeOf = (p: { name: string }) => homes[`sadbox-${p.name}`];
const put = (home: string, path: string, text: string) => {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), text);
};
const json = (home: string, path: string) => JSON.parse(readFileSync(join(home, path), "utf8"));
const stored = (tool: string, file: string) =>
  db.query<{ data: string }, [string, string]>(
    "SELECT data FROM agent_settings WHERE tool = ? AND file = ?").get(tool, file)?.data ?? null;

const driver = getDriver();
const realExec = driver.execWithStdin.bind(driver);
const exec = spyOn(driver, "execWithStdin").mockImplementation(async (ref, shellCmd, stdin, opts) => {
  if (!shellCmd.startsWith("exec ")) return realExec(ref, shellCmd, stdin, opts);
  expect(shellCmd).toBe("exec /home/agent/.bun/bin/bun run -");
  const script = new TextDecoder().decode(stdin as Uint8Array);
  const r = Bun.spawnSync([process.execPath, "run", "-"], {
    stdin: new TextEncoder().encode(script),
    env: { ...process.env, HOME: homes[ref] },
    stderr: "pipe",
  });
  return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
});

afterAll(() => {
  exec.mockRestore();
  db.run("DELETE FROM agent_settings");
  db.run("DELETE FROM settings_seen");
  for (const h of Object.values(homes)) rmSync(h, { recursive: true, force: true });
});

beforeEach(() => {
  db.run("DELETE FROM agent_settings");
  db.run("DELETE FROM settings_seen");
  for (const p of [A, B, C]) {
    const ref = `sadbox-${p.name}`;
    if (homes[ref]) rmSync(homes[ref], { recursive: true, force: true });
    homes[ref] = mkdtempSync(join(tmpdir(), "sadbox-settings-"));
  }
});

const CLAUDE_SETTINGS = {
  model: "sonnet", theme: "dark", effortLevel: "high", editorMode: "vim",
  env: { ANTHROPIC_API_KEY: "sk-ant-secret", SAFE_FLAG: "1" },
  permissions: { allow: ["Bash(npm test)"] },
};
const CLAUDE_JSON = {
  theme: "dark", model: "opus", hasCompletedOnboarding: true, lastOnboardingVersion: "1.2.3",
  userID: "private-user-id", oauthAccount: { email: "user@example.com" }, projects: { "/work": { history: [] } },
};
const OMP_CONFIG = "theme:\n  dark: dark-catppuccin\nmodelRoles:\n  default: anthropic/claude-sonnet\n";
const OPENCODE_JSON = {
  model: "anthropic/claude-sonnet",
  provider: { anthropic: { options: { apiKey: "sk-opencode-secret", baseURL: "https://api.anthropic.com" } } },
};
const OPENCODE_CLI = { theme: { name: "tokyonight", mode: "dark" }, cursor: { style: "block" } };

function seedAll(home: string) {
  put(home, ".claude/settings.json", JSON.stringify(CLAUDE_SETTINGS, null, 2));
  put(home, ".claude.json", JSON.stringify(CLAUDE_JSON, null, 2));
  put(home, ".omp/agent/config.yml", OMP_CONFIG);
  put(home, ".config/opencode/opencode.json", JSON.stringify(OPENCODE_JSON, null, 2));
  put(home, ".config/opencode/cli.json", JSON.stringify(OPENCODE_CLI, null, 2));
}

describe("shared agent settings", () => {
  test("captures preferences from a VM and copies them into another without credentials", async () => {
    seedAll(homeOf(A));
    const cap = await captureAgentSettings(A);
    expect(cap.captured.sort()).toEqual([
      "claude:claude.json", "claude:settings.json", "omp:config.yml",
      "opencode:cli.json", "opencode:opencode.json",
    ]);
    expect((await captureAgentSettings(A)).captured).toEqual([]); // nothing new

    const views = listAgentSettings();
    expect(views.map((v) => [v.tool, v.files.sort(), v.fromProject])).toEqual([
      ["claude", ["claude.json", "settings.json"], A.name],
      ["omp", ["config.yml"], A.name],
      ["opencode", ["cli.json", "opencode.json"], A.name],
    ]);

    const claude = stored("claude", "settings.json")!;
    expect(claude).toContain('"model": "sonnet"');
    expect(claude).toContain("SAFE_FLAG");
    expect(claude).not.toContain("sk-ant-secret");
    expect(claude).not.toContain("ANTHROPIC_API_KEY");
    const claudeJson = stored("claude", "claude.json")!;
    expect(claudeJson).toContain('"theme":"dark"');
    expect(claudeJson).toContain("hasCompletedOnboarding");
    expect(claudeJson).not.toContain("userID");
    expect(claudeJson).not.toContain("oauthAccount");
    expect(claudeJson).not.toContain("projects");
    const opencode = stored("opencode", "opencode.json")!;
    expect(opencode).toContain("anthropic/claude-sonnet");
    expect(opencode).toContain("https://api.anthropic.com");
    expect(opencode).not.toContain("sk-opencode-secret");
    expect(opencode).not.toContain("apiKey");

    // B has its own VM-specific .claude.json fields; the merge keeps them
    put(homeOf(B), ".claude.json", JSON.stringify({
      theme: "light", userID: "keep-me", projects: { "/mine": { history: [1] } },
    }));

    expect((await applyAgentSettings(B)).sort()).toEqual([
      "claude/claude.json", "claude/settings.json", "omp/config.yml",
      "opencode/cli.json", "opencode/opencode.json",
    ]);
    expect(json(homeOf(B), ".claude/settings.json")).toMatchObject({
      model: "sonnet", theme: "dark", effortLevel: "high", editorMode: "vim",
      env: { SAFE_FLAG: "1" },
      permissions: { allow: ["Bash(npm test)"] },
    });
    expect(json(homeOf(B), ".claude/settings.json").env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(json(homeOf(B), ".claude.json")).toMatchObject({
      theme: "dark", model: "opus", hasCompletedOnboarding: true,
      userID: "keep-me", projects: { "/mine": { history: [1] } },
    });
    expect(json(homeOf(B), ".claude.json").oauthAccount).toBeUndefined();
    expect(readFileSync(join(homeOf(B), ".omp/agent/config.yml"), "utf8")).toBe(OMP_CONFIG);
    expect(json(homeOf(B), ".config/opencode/cli.json")).toEqual(OPENCODE_CLI);
    const oc = json(homeOf(B), ".config/opencode/opencode.json");
    expect(oc.model).toBe("anthropic/claude-sonnet");
    expect(oc.provider.anthropic.options.baseURL).toBe("https://api.anthropic.com");
    expect(oc.provider.anthropic.options.apiKey).toBeUndefined();
    expect(statSync(join(homeOf(B), ".config/opencode/cli.json")).mode & 0o777).toBe(0o600);

    expect(await applyAgentSettings(B)).toEqual([]); // already current
    expect((await captureAgentSettings(B)).captured).toEqual([]); // as sadbox left it
  });

  test("the newest setting wins and an old VM does not bring the previous one back", async () => {
    put(homeOf(A), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "dark", mode: "dark" } }));
    expect((await captureAgentSettings(A)).captured).toEqual(["opencode:cli.json"]);
    expect(await applyAgentSettings(B)).toEqual(["opencode/cli.json"]);

    // edit the setting in A; B is still holding what sadbox put there
    put(homeOf(A), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "light", mode: "light" } }));
    expect((await captureAgentSettings(A)).captured).toEqual(["opencode:cli.json"]);
    expect((await captureAgentSettings(B)).captured).toEqual([]);
    expect(JSON.parse(stored("opencode", "cli.json")!).theme.name).toBe("light");

    expect(await applyAgentSettings(B)).toEqual(["opencode/cli.json"]);
    expect(json(homeOf(B), ".config/opencode/cli.json").theme.name).toBe("light");
    expect(await applyAgentSettings(C)).toEqual(["opencode/cli.json"]);
    expect(json(homeOf(C), ".config/opencode/cli.json").theme.name).toBe("light");
  });

  test("ignores malformed and symlinked files; preserves commented JSONC", async () => {
    const outside = join(homes[`sadbox-${A.name}`], "outside.json");
    writeFileSync(outside, JSON.stringify({ theme: "outside" }));
    mkdirSync(join(homeOf(A), ".claude"), { recursive: true });
    symlinkSync(outside, join(homeOf(A), ".claude.json"));
    put(homeOf(A), ".claude/settings.json", "{ not json");
    const jsonc = '// my theme\n{ "model": "a/b", "theme": "dark", }\n';
    put(homeOf(A), ".config/opencode/opencode.jsonc", jsonc);

    expect((await captureAgentSettings(A)).captured).toEqual(["opencode:opencode.jsonc"]);
    expect(stored("opencode", "opencode.jsonc")).toBe(jsonc);
    expect(await applyAgentSettings(B)).toEqual(["opencode/opencode.jsonc"]);
    expect(readFileSync(join(homeOf(B), ".config/opencode/opencode.jsonc"), "utf8")).toBe(jsonc);
  });

  test("strips credential-like keys from commented JSONC and YAML", async () => {
    const jsonc = `// opencode config
{
  "model": "anthropic/claude-sonnet",
  "provider": { "anthropic": { "options": { "apiKey": "sk-oc-secret", "baseURL": "https://api.anthropic.com" } } },
}
`;
    put(homeOf(A), ".config/opencode/opencode.jsonc", jsonc);
    const yaml = `# omp config
theme:
  dark: dark-catppuccin
providers:
  anthropic:
    apiKey: sk-omp-secret
    baseURL: https://api.anthropic.com
`;
    put(homeOf(A), ".omp/agent/config.yml", yaml);

    expect((await captureAgentSettings(A)).captured.sort()).toEqual(["omp:config.yml", "opencode:opencode.jsonc"]);
    const savedJsonc = stored("opencode", "opencode.jsonc")!;
    expect(savedJsonc).not.toContain("sk-oc-secret");
    expect(savedJsonc).not.toContain("apiKey");
    expect(JSON.parse(savedJsonc)).toMatchObject({
      model: "anthropic/claude-sonnet",
      provider: { anthropic: { options: { baseURL: "https://api.anthropic.com" } } },
    });
    const savedYaml = stored("omp", "config.yml")!;
    expect(savedYaml).not.toContain("sk-omp-secret");
    expect(savedYaml).not.toContain("apiKey");
    expect(Bun.YAML.parse(savedYaml)).toMatchObject({
      theme: { dark: "dark-catppuccin" },
      providers: { anthropic: { baseURL: "https://api.anthropic.com" } },
    });
  });

  test("a failed apply keeps the VM's old value from winning", async () => {
    put(homeOf(B), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "dark" } }));
    await captureAgentSettings(B);
    put(homeOf(A), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "light" } }));
    await captureAgentSettings(A);
    // make the atomic write fail while B's old file stays in place
    mkdirSync(join(homeOf(B), ".config/opencode/cli.json.sadbox-tmp"), { recursive: true });

    expect(await applyAgentSettings(B)).toEqual([]);
    expect((await captureAgentSettings(B)).captured).toEqual([]);
    expect(JSON.parse(stored("opencode", "cli.json")!).theme.name).toBe("light");
  });

  test("a failed apply seeds a baseline when the VM had none", async () => {
    put(homeOf(B), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "dark" } }));
    put(homeOf(A), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "light" } }));
    await captureAgentSettings(A);
    mkdirSync(join(homeOf(B), ".config/opencode/cli.json.sadbox-tmp"), { recursive: true });

    expect(await applyAgentSettings(B)).toEqual([]);
    expect((await captureAgentSettings(B)).captured).toEqual([]);
    expect(JSON.parse(stored("opencode", "cli.json")!).theme.name).toBe("light");
  });

  test("deleting a preference file clears the shared setting it came from", async () => {
    put(homeOf(A), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "dark" } }));
    await captureAgentSettings(A);
    rmSync(join(homeOf(A), ".config/opencode/cli.json"));

    expect((await captureAgentSettings(A)).captured).toEqual([]);
    expect(listAgentSettings()).toEqual([]);
    expect(await applyAgentSettings(B)).toEqual([]);
  });

  test("deleting an old value does not clear a newer VM's setting", async () => {
    put(homeOf(A), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "dark" } }));
    await captureAgentSettings(A);
    put(homeOf(B), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "light" } }));
    await captureAgentSettings(B);
    rmSync(join(homeOf(A), ".config/opencode/cli.json"));

    expect((await captureAgentSettings(A)).captured).toEqual([]);
    expect(JSON.parse(stored("opencode", "cli.json")!).theme.name).toBe("light");
  });

  test("settingsTick captures from a running VM", async () => {
    put(homeOf(A), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "solarized" } }));
    await settingsTick(A.id);
    expect(listAgentSettings()).toEqual([expect.objectContaining({
      tool: "opencode", files: ["cli.json"], fromProject: A.name, bytes: expect.any(Number),
    })]);
  });

  test("forget removes shared settings without letting VMs recapture them", async () => {
    put(homeOf(A), ".config/opencode/cli.json", JSON.stringify({ theme: { name: "dark" } }));
    await captureAgentSettings(A);
    expect(forgetAgentSettings("opencode")).toBe(true);
    expect(forgetAgentSettings("opencode")).toBe(false);
    expect(listAgentSettings()).toEqual([]);
    expect(await applyAgentSettings(B)).toEqual([]);
    // the running VM still has the forgotten file; unchanged, it must not come back
    expect((await captureAgentSettings(A)).captured).toEqual([]);
    expect(listAgentSettings()).toEqual([]);
  });
});
