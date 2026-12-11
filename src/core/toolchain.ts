// The agent/dev toolchain baked into the base image. Surfaced in the UI so an
// operator sees what a VM ships with (new-project form: the base image; detail
// view: probed from the actual VM, so an older VM correctly shows what it lacks).
import { config } from "../config";
import { getDriver } from "../driver";

export interface ToolInfo {
  key: string;
  label: string;
  version: string | null; // null ⇒ not installed in this VM/image
}

// order = display order; `cmd` is the version invocation run in the guest.
// `shell` marks a command that is a shell function, not a binary on PATH (nvm):
// the probe runs it under bash, because nvm.sh refuses to load in POSIX sh.
const TOOLS: { key: string; label: string; cmd: string; shell?: boolean }[] = [
  { key: "claude",   label: "Claude Code", cmd: "claude --version" },
  { key: "omp",      label: "omp",         cmd: "omp --version" },
  { key: "opencode", label: "opencode",    cmd: "opencode --version" },
  { key: "bun",      label: "Bun",         cmd: "bun --version" },
  { key: "node",     label: "Node.js",     cmd: "node --version" },
  { key: "npm",      label: "npm",         cmd: "npm --version" },
  { key: "nvm",      label: "nvm",         cmd: "nvm --version", shell: true },
  { key: "git",      label: "git",         cmd: "git --version" },
  { key: "rg",       label: "ripgrep",     cmd: "rg --version" },
  { key: "jq",       label: "jq",          cmd: "jq --version" },
  { key: "tmux",     label: "tmux",        cmd: "tmux -V" },
  { key: "vim",      label: "vim",         cmd: "vim --version" },
];

// In a running VM only the tools that can change in place are probed (S-04);
// the rest come from the base image, shown read-only. nvm is a shell function,
// so the image probe sources it; the VM probe never needs to.
const VM_KEYS = new Set(["claude", "omp", "opencode", "bun"]);
const VM_TOOLS = TOOLS.filter((t) => VM_KEYS.has(t.key));

// A POSIX-sh script that prints "<key>\t<first line of version output>" for
// each tool. PATH is set explicitly (the agents live in ~/.local/bin and
// ~/.bun/bin, node under ~/.nvm/current/bin) so this works under a plain
// `sh -c`, not just a login shell. A shell-function tool (nvm) runs in bash:
// nvm.sh does not load in dash, which is what `sh` is on Debian.
export function probeScript(tools: { key: string; label: string; cmd: string; shell?: boolean }[] = TOOLS): string {
  // One slow or stuck tool must not swallow the rest of the answer: each
  // command is capped. (Starting an agent can take a few seconds on an Intel
  // Mac; `head -1` closes the pipe as soon as it prints.)
  const lines = tools.map((t) => {
    if (t.shell) {
      return `[ -s "$HOME/.nvm/nvm.sh" ] && printf '${t.key}\\t%s\\n' "$(bash -c '. "$HOME/.nvm/nvm.sh" --no-use >/dev/null 2>&1; ${t.cmd} 2>/dev/null' | head -1)"`;
    }
    const bin = t.cmd.split(" ")[0];
    return `command -v ${bin} >/dev/null 2>&1 && printf '${t.key}\\t%s\\n' "$($TO ${t.cmd} 2>/dev/null | head -1)"`;
  });
  return `export PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.nvm/current/bin:$PATH"
TO=""; command -v timeout >/dev/null 2>&1 && TO="timeout 4s"
${lines.join("\n")}`;
}

// Pull a clean version token out of a tool's raw `--version` line, e.g.
// "git version 2.47.3" → "2.47.3", "omp/18.2.0" → "18.2.0", "tmux 3.5a" → "3.5a".
function cleanVersion(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  return t.match(/\d+[\w.\-]*/)?.[0] ?? t;
}

/** Parse the probe stdout into the canonical tool list (order preserved,
 *  tools not printed by the guest reported as version:null). */
export function parseToolchain(stdout: string): ToolInfo[] {
  const found = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab > 0) found.set(line.slice(0, tab).trim(), line.slice(tab + 1).trim());
  }
  return TOOLS.map((t) => ({
    key: t.key,
    label: t.label,
    version: found.has(t.key) ? cleanVersion(found.get(t.key)!) : null,
  }));
}

/** Probe the toolchain inside a running VM. */
export async function vmToolchain(ref: string, timeoutMs?: number, opts: { all?: boolean } = {}): Promise<ToolInfo[]> {
  const driver = getDriver();
  const r = await driver.exec(ref, ["sh", "-c", probeScript(opts.all ? TOOLS : VM_TOOLS)], { timeoutMs });
  // A timed-out probe may have printed the first few tools; returning that as
  // the whole answer would cache nulls for everything after it.
  if (r.exitCode === 124) throw new Error("toolchain probe timed out");
  if (r.exitCode !== 0 && !r.stdout) throw new Error("toolchain probe failed");
  return parseToolchain(r.stdout);
}

/** A VM probe (the four agent tools) plus the base image's tools for the rest,
 *  in display order. `base` null leaves the VM's answer as it is. */
export function mergeToolchains(vm: ToolInfo[], base: ToolInfo[] | null): ToolInfo[] {
  if (!base) return vm;
  const by = new Map(base.map((t) => [t.key, t]));
  for (const t of vm) by.set(t.key, t);
  return TOOLS.map((t) => by.get(t.key) ?? { key: t.key, label: t.label, version: null });
}

// --- base-image toolchain (for the new-project form) ------------------------
// Probed once in a throwaway instance of the image, then cached by image ref for a
// short TTL (the base image only changes on `sadbox setup`).
const CACHE_TTL_MS = 10 * 60_000;
let cache: { image: string; recipe: string | null; at: number; tools: ToolInfo[] } | null = null;

async function imageExists(image: string): Promise<boolean> {
  return (await getDriver().images.recipe(image)) !== undefined;
}

/** The image a new project would boot from (base image, or a fallback for
 *  dev checkouts that haven't rebuilt yet). Mirrors projects.resolveImage. */
async function resolveBaseImage(): Promise<string> {
  for (const img of [config.baseImage, ...config.baseImageFallbacks]) {
    if (await imageExists(img)) return img;
  }
  return config.baseImage;
}

/** Toolchain baked into the image new projects use. Cached; pass force to
 *  re-probe (e.g. after rebuilding the base image without restarting). The
 *  cache also follows the image's recipe label, so `sadbox update` rebuilding
 *  it in another process is picked up instead of serving old versions. */
export async function baseImageToolchain(force = false): Promise<{ image: string; tools: ToolInfo[] }> {
  const image = await resolveBaseImage();
  const recipe = (await getDriver().images.recipe(image).catch(() => undefined)) ?? null;
  if (!force && cache && cache.image === image && cache.recipe === recipe && Date.now() - cache.at < CACHE_TTL_MS) {
    return { image, tools: cache.tools };
  }
  const r = await getDriver().images.probe(image, probeScript());
  if (r.exitCode !== 0) throw new Error(`could not probe base image ${image}`);
  const tools = parseToolchain(r.stdout);
  cache = { image, recipe, at: Date.now(), tools };
  return { image, tools };
}
