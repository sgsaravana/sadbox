// What a source folder sends into a VM (S-02): a repository's tracked and
// untracked-but-not-ignored files, or — for a plain folder — everything except
// build output and whatever the folder's `.gitignore` names. Both honour a
// `.sadboxignore` at the top of the folder, with gitignore-style lines:
//
//   node_modules     a name anywhere in the tree
//   /dist            only at the top
//   *.log            a glob (no slash: any folder)
//   !keep.log        bring one back
//
// This is deliberately a small subset of gitignore; it is applied before the
// tar is built, so an excluded `node_modules` is never read or copied.
import { existsSync, readFileSync, readdirSync, lstatSync } from "fs";
import { join } from "path";

interface Rule { re: RegExp; negate: boolean }

export interface IgnoreRules {
  ignores(rel: string): boolean;
}

const NONE: IgnoreRules = { ignores: () => false };

/** Build output a plain folder almost never means to send to a VM. */
const BUILD_OUTPUT = [
  "node_modules", "bower_components", ".venv", "venv", "target", "dist", "build",
  "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", "coverage",
  ".pytest_cache", ".mypy_cache", ".gradle",
];

function escapeRe(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** A gitignore-ish glob (supporting **) to a regex body. */
function globBody(pat: string): string {
  let out = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") { out += "(?:.*/)?"; i += 2; } // "a/**/b" also matches "a/b"
        else { out += ".*"; i++; }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += escapeRe(c);
  }
  return out;
}

function compileLine(raw: string): Rule | null {
  let line = raw.trim();
  if (!line || line.startsWith("#")) return null;
  let negate = false;
  if (line.startsWith("!")) { negate = true; line = line.slice(1).trim(); }
  if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
  if (!line) return null;
  line = line.replace(/\/+$/, "");
  const anchored = line.startsWith("/");
  if (anchored) line = line.slice(1);
  if (!line) return null;
  const hasSlash = line.includes("/");
  // A pattern matches a path, and a directory also everything under it (a
  // pattern without a slash matches that name at any depth).
  const re = new RegExp(`${anchored || hasSlash ? "^" : "(^|/)"}${globBody(line)}(?:/.*)?$`);
  return { re, negate };
}

function parse(text: string): Rule[] {
  return text.split(/\r?\n/).map(compileLine).filter((r): r is Rule => r !== null);
}

export function loadIgnore(folder: string, opts: { plain: boolean }): IgnoreRules {
  const rules: Rule[] = [];
  if (opts.plain) {
    // a plain folder has no git to apply its .gitignore; do it here
    for (const name of [".gitignore", ".sadboxignore"]) {
      const file = join(folder, name);
      if (existsSync(file)) { try { rules.push(...parse(readFileSync(file, "utf8"))); } catch {} }
    }
    // build output, unless the folder's own ignore files say otherwise
    rules.unshift(...BUILD_OUTPUT.map((name) => compileLine(name)!));
  } else {
    const file = join(folder, ".sadboxignore");
    if (existsSync(file)) { try { rules.push(...parse(readFileSync(file, "utf8"))); } catch {} }
  }
  if (!rules.length) return NONE;
  return {
    ignores(rel: string) {
      let ignored = false;
      for (const r of rules) if (r.re.test(rel)) ignored = !r.negate;
      return ignored;
    },
  };
}

/** Files and symlinks in a plain folder, relative to it, minus `.git`, build
 *  output and the ignore rules. Directories themselves are not copied (an
 *  empty one has nothing to send). */
export function plainFiles(folder: string, rules: IgnoreRules): string[] {
  return (readdirSync(folder, { recursive: true }) as string[])
    .filter((rel) => !rel.split("/").includes(".git"))
    .filter((rel) => {
      try { const s = lstatSync(join(folder, rel)); return s.isFile() || s.isSymbolicLink(); } catch { return false; }
    })
    .filter((rel) => !rules.ignores(rel));
}
