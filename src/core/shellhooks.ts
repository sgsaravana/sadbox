import { config } from "../config";

const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** Shell snippet installed into .bashrc/.profile: loads the no-secret proxy env
 *  and the vault env file, and reloads both before each interactive prompt. */
export function shellHookBlock(home = config.guestHome): string {
  const env = sq(`${home}/.sadbox/env`);
  const names = sq(`${home}/.sadbox/env.names`);
  const net = sq(`${home}/.sadbox/net.env`);
  return [
    "# >>> sadbox env refresh >>>",
    "sadbox_refresh_env() {",
    `  if [ -r ${names} ]; then`,
    "    while IFS= read -r __sadbox_key; do",
    "      [ -n \"$__sadbox_key\" ] && unset \"$__sadbox_key\"",
    `    done < ${names}`,
    "  fi",
    `  if [ -r ${env} ]; then set -a; . ${env}; set +a; fi`,
    `  if [ -r ${net} ]; then . ${net}; fi`,
    "}",
    "sadbox_refresh_env",
    "if [ -n \"\${BASH_VERSION:-}\" ] && [ -z \"\${__SADBOX_PROMPT_HOOK:-}\" ]; then",
    "  __SADBOX_PROMPT_HOOK=1",
    "  case \";\${PROMPT_COMMAND:-};\" in *\";sadbox_refresh_env;\"*) ;; *) PROMPT_COMMAND=\"sadbox_refresh_env\${PROMPT_COMMAND:+;$PROMPT_COMMAND}\";; esac",
    "fi",
    "# <<< sadbox env refresh <<<",
  ].join("\n");
}

/** Idempotently install `shellHookBlock` into the agent's .bashrc and .profile. */
export function shellHookScript(home = config.guestHome): string {
  const files = [sq(`${home}/.bashrc`), sq(`${home}/.profile`)];
  return `for f in ${files.join(" ")}; do ` +
    `grep -q 'sadbox env refresh' "$f" 2>/dev/null || printf '%s\\n' ${sq(shellHookBlock(home))} >> "$f"; ` +
    `done; chown ${config.guestUser}:${config.guestUser} ${files.join(" ")} 2>/dev/null; true`;
}
