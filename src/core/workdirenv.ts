import { dirname } from "node:path";

// A managed block in the project's workdir `.env`, for apps that read `.env`
// directly instead of inheriting process environment. Only proxy placeholders
// are written — never a fetch item's real value — so the block is safe to keep
// with the workdir. The rest of the user's `.env` is left byte-for-byte alone;
// the block is replaced on every rewrite and removed when no proxy items remain.

export const WORKDIR_ENV_START = "# >>> sadbox managed (vault placeholders) >>>";
export const WORKDIR_ENV_END = "# <<< sadbox managed <<<";

const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** Shell command that rewrites only the managed block in `path` with `lines`. */
export function workdirEnvCommand(path: string, lines: string[]): string {
  const block = lines.length
    ? `cat >> "$t" <<'SADBOX_WORKDIR_ENV_EOF'\n${WORKDIR_ENV_START}\n${lines.join("\n")}\n${WORKDIR_ENV_END}\nSADBOX_WORKDIR_ENV_EOF\n`
    : "";
  // With no placeholders and no managed block, leave an existing .env
  // byte-for-byte alone (including its mode); only create/remove the block
  // when there is one.
  const preserve = lines.length
    ? ""
    : `if [ ! -f "$f" ]; then exit 0; fi; ` +
      `if ! grep -qF ${sq(WORKDIR_ENV_START)} "$f" && ! grep -qF ${sq(WORKDIR_ENV_END)} "$f"; then exit 0; fi; `;
  return `set -e; ` +
    `f=${sq(path)}; ` +
    `if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then echo "sadbox: workdir .env is not a plain file" >&2; exit 4; fi; ` +
    preserve +
    `mkdir -p ${sq(dirname(path))}; ` +
    `t="$f.sadbox-tmp"; trap 'rm -f "$t"' 0; ` +
    `if [ -f "$f" ]; then awk -v a=${sq(WORKDIR_ENV_START)} -v b=${sq(WORKDIR_ENV_END)} ` +
    `'$0==a{skip=1;next} $0==b{skip=0;next} !skip{print}' "$f" > "$t"; else : > "$t"; fi; ` +
    block +
    `if [ ! -s "$t" ] && [ ! -f "$f" ]; then exit 0; fi; ` +
    `chmod 600 "$t"; mv "$t" "$f"; trap - 0`;
}
