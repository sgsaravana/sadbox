// The two small programs sadbox places inside a VM. A VM has no network
// interface, so:
//   relay.js   — what HTTP(S)_PROXY points at. It listens on the guest's
//                loopback for the VM's programs, and on a unix socket that is
//                published to the host. The host keeps a few idle connections
//                ("carriers") dialed into that socket; each program that
//                connects is joined to one, and from then on that carrier is an
//                ordinary proxy connection. The host is always the one dialing,
//                so the supervisor can restart without the VM noticing more
//                than a short wait.
//   connect.js — bridges its stdin/stdout to a port on the guest's loopback, so
//                the host can reach an app in the VM over `exec` (port forwards).
//   bridge.js  — the guest relay (A-02): one long-lived process per VM that the
//                host reaches over the agent's `connect`; the host sends the
//                port on the first line, the guest dials it and splices bytes.
//                Replaces a `connect.js` process per forward/route/link
//                connection; `connect.js` stays for VMs without the agent.
// All three run on the Bun that the base image already ships. They are installed
// root-owned, outside the agent's home.
import { config } from "../config";
import { getDriver } from "../driver";
import { dockerBin } from "../driver/docker";

const driver = getDriver();

const RELAY_JS = `const net = require("node:net"), fs = require("node:fs"), path = require("node:path");
const [port, sock] = [Number(process.argv[2]), process.argv[3]];
const maxIdle = Math.max(1, Number(process.argv[4]) || 8);
process.umask(0o177); // the carrier socket is created 0600, never briefly open
const carriers = [], waiting = [];
const drop = (list, x) => { const i = list.indexOf(x); if (i >= 0) list.splice(i, 1); };

function join(w, u) {
  const c = w.c; w.u = u;
  u.on("data", (d) => { if (!c.write(d)) u.pause(); });
  c.on("drain", () => u.resume()); u.on("drain", () => c.resume());
  u.on("end", () => c.end()); u.on("close", () => c.destroy());
  for (const d of w.buf) u.write(d);
  w.buf = [];
  if (w.ended) u.end();
}
function pair() {
  while (carriers.length && waiting.length) {
    const u = carriers.shift(), w = waiting.shift();
    clearTimeout(w.timer); join(w, u);
  }
}

fs.mkdirSync(path.dirname(sock), { recursive: true });
try { fs.unlinkSync(sock); } catch {}
// A supervisor that restarts leaves its old carriers in this list: the host
// closed its unix ends, but vfkit's vsock bridge does not forward a half-close
// to the guest, so these sockets never see EOF. The new supervisor dials a
// fresh set; keep at most maxIdle idle carriers and drop the oldest, which
// closes them from the guest side and frees the stale bridge too.
function trimIdle() {
  while (carriers.length > maxIdle) {
    const u = carriers.shift();
    try { u.destroy(); } catch (e) {}
  }
}
net.createServer((u) => {                       // a carrier, dialed in by the host
  u.on("error", () => {}); u.on("close", () => drop(carriers, u));
  carriers.push(u); pair(); trimIdle();
}).listen(sock, () => { try { fs.chmodSync(sock, 0o600); } catch (e) {} });

net.createServer((c) => {                       // a program in this VM
  const w = { c, u: null, buf: [], ended: false, timer: null };
  c.on("error", () => {});
  c.on("data", (d) => { if (!w.u) w.buf.push(d); else if (!w.u.write(d)) c.pause(); });
  c.on("end", () => { w.ended = true; if (w.u) w.u.end(); });
  c.on("close", () => { clearTimeout(w.timer); drop(waiting, w); if (w.u) w.u.destroy(); });
  // no carrier free: the supervisor is busy or restarting — wait a little for one
  w.timer = setTimeout(() => c.destroy(), 20000);
  waiting.push(w); pair();
}).listen(port, "127.0.0.1");
`;

const CONNECT_JS = `const net = require("node:net");
const port = Number(process.argv[2]);
// A dev server told to listen on "localhost" can end up on either loopback
// family (Bun/Node bind whichever address this VM's localhost resolves to), so
// try IPv4 first and then IPv6. An app on ::1 only is otherwise unreachable.
const hosts = ["127.0.0.1", "::1"];
let next = 0;
function connect() {
  const s = net.connect(port, hosts[next]);
  let up = false;
  s.on("connect", () => {
    up = true;
    process.stdin.on("data", (d) => { if (!s.write(d)) process.stdin.pause(); });
    s.on("drain", () => process.stdin.resume());
    process.stdin.on("end", () => s.end());
    s.on("data", (d) => { if (!process.stdout.write(d)) s.pause(); });
    process.stdout.on("drain", () => s.resume());
    // let stdout flush what the app sent before exiting
    s.on("close", () => process.stdout.write("", () => process.exit(0)));
  });
  s.on("error", () => {
    if (!up && ++next < hosts.length) return connect();
    process.exit(1);
  });
}
connect();
`;

// The guest relay (A-02). One process per VM, root-owned, started by the host
// (bridgeStartScript). The host reaches it through the agent's `connect` and
// sends the target port as the first line; everything after that is the app's
// bytes, spliced both ways. A connection the host never uses is dropped, so a
// half-open carrier cannot pile up.
export const guestBridgeProgram = `const net = require("node:net"), fs = require("node:fs"), path = require("node:path");
const sock = process.argv[2], max = Number(process.argv[3]) || 256;
const hosts = ["127.0.0.1", "::1"];
let open = 0;
process.umask(0o177); // the carrier socket is created 0600, never briefly open

// The app may be on either loopback family (as connect.js allows), so try IPv4
// and then IPv6. allowHalfOpen: a host that sends its request and then a FIN
// (some HTTP clients do) must still get the app's answer back.
function dial(port, ok) {
  let next = 0;
  const attempt = () => {
    const u = net.connect({ port, host: hosts[next], allowHalfOpen: true });
    u.once("connect", () => { u.removeAllListeners("error"); ok(u); });
    u.once("error", () => { if (++next < hosts.length) attempt(); else ok(null); });
  };
  attempt();
}

function serve(c) {
  if (open >= max) { c.destroy(); return; }   // one burst must not starve the rest
  open++;
  let up = null, done = false, timer = null, ended = false, head = "", mode = "head";
  const pending = [];
  const finish = () => {
    if (done) return;
    done = true; open--;
    if (timer) clearTimeout(timer);
    try { c.end(); } catch (e) {}
    if (up) try { up.end(); } catch (e) {}
  };
  // Bytes that arrive before the app is connected are held, not dropped. (No
  // pause()+resume() for this: under Bun a socket paused here never reports
  // the host's EOF after resuming.)
  c.on("data", (d) => {
    if (mode === "head") {
      head += d.toString("latin1");
      const nl = head.indexOf("\\n");
      if (nl < 0) { if (head.length > 32) finish(); return; }
      mode = "pending";
      const digits = head.slice(0, nl).trim();
      const port = Number(digits);
      if (!/^[0-9]{1,5}$/.test(digits) || port < 1 || port > 65535) return finish();
      const rest = Buffer.from(head.slice(nl + 1), "latin1");
      if (rest.length) pending.push(rest);
      dial(port, (u) => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (!u) return finish();                // nothing on that port in the VM
        up = u; mode = "spliced";
        u.on("error", finish); u.on("close", finish);
        u.on("drain", () => c.resume());
        c.on("drain", () => u.resume());
        u.on("data", (b) => { if (!c.write(b)) u.pause(); });
        u.on("end", () => { try { c.end(); } catch (e) {} });
        for (const b of pending) if (b.length) u.write(b);
        pending.length = 0;
        if (ended) u.end();
      });
      return;
    }
    if (mode === "pending") { pending.push(Buffer.from(d)); return; }
    if (!up.write(d)) c.pause();
  });
  c.on("end", () => { ended = true; if (up) up.end(); });
  c.on("error", finish);
  c.on("close", finish);
  timer = setTimeout(finish, 20000);           // a carrier the host never sent a port on
}

fs.mkdirSync(path.dirname(sock), { recursive: true });
try { fs.unlinkSync(sock); } catch (e) {}
const server = net.createServer({ allowHalfOpen: true }, serve);
server.on("error", (e) => { console.error("sadbox relay: " + e.message); process.exit(1); });
server.listen(sock, () => { try { fs.chmodSync(sock, 0o600); } catch (e) {} });
`;

// `sadbox-vault`: the vault from inside the VM (docs/research/12, V5). It asks
// the proxy for http://vault.sadbox.internal, which the proxy answers itself.
// Errors go to stderr with a non-zero exit, so `$(sadbox-vault get X)` never
// captures an error message as a value.
const VAULT_SH = `#!/bin/sh
# sadbox-vault — this project's vault items, fetched at runtime.
#   sadbox-vault list              the items this project may use (no values)
#   sadbox-vault get NAME          an item's value on stdout — may wait for the owner to allow it
#   sadbox-vault get --json NAME   {"name", "type", "value"}
# A proxy item is not fetched: its placeholder is in $NAME, and the proxy swaps in the value.
[ -f ${config.guestNetEnvFile} ] && . ${config.guestNetEnvFile}
proxy="\${HTTP_PROXY:-http://127.0.0.1:${config.guestProxyPort}}"
base=http://vault.sadbox.internal/v1
q() {
  umask 077; tmp=$(mktemp) || exit 1
  code=$(curl -sS --max-time 180 --proxy "$proxy" -o "$tmp" -w '%{http_code}' "$1") || { rm -f "$tmp"; exit 1; }
  if [ "$code" -ge 400 ]; then cat "$tmp" >&2; rm -f "$tmp"; exit 1; fi
  cat "$tmp"; rm -f "$tmp"
}
case "$1" in
  list|"") q "$base/" ;;
  get)
    shift; fmt=""
    [ "$1" = "--json" ] && { fmt="?format=json"; shift; }
    [ -n "$1" ] || { echo "usage: sadbox-vault get [--json] NAME" >&2; exit 2; }
    q "$base/$1$fmt" ;;
  -h|--help|help) sed -n '2,6p' "$0" | cut -c3- ;;
  *) echo "usage: sadbox-vault list | get [--json] NAME" >&2; exit 2 ;;
esac
`;

// `git-credential-sadbox`: git's credential helper in every VM (system-wide).
// For an https host it asks the proxy for the vault's proxy item bound to that
// host and hands git its placeholder as the password — git sends it in Basic
// auth and the proxy swaps in the real token. So `git clone https://github.com/…`
// works with the vault's GITHUB_TOKEN, and the token never enters the VM (a
// project's own remote token is such an item too — core/gittoken.ts). A
// ~/.git-credentials someone wrote in the VM is left to go first; with nothing
// in the vault for the host, git carries on as it would without.
const GIT_CREDENTIAL_SH = `#!/bin/sh
[ "$1" = get ] || exit 0
proto= host=
while IFS= read -r l && [ -n "$l" ]; do
  case "$l" in protocol=*) proto=\${l#protocol=} ;; host=*) host=\${l#host=} ;; esac
done
[ "$proto" = https ] && [ -n "$host" ] || exit 0
grep -qsF "@$host" "$HOME/.git-credentials" && exit 0
[ -f ${config.guestNetEnvFile} ] && . ${config.guestNetEnvFile}
proxy="\${HTTP_PROXY:-http://127.0.0.1:${config.guestProxyPort}}"
curl -sf --max-time 15 --proxy "$proxy" "http://vault.sadbox.internal/git/credential?host=$host" || exit 0
`;

const relayPath = `${config.guestToolsDir}/relay.js`;
const connectPath = `${config.guestToolsDir}/connect.js`;
const bridgePath = `${config.guestToolsDir}/bridge.js`;

const installed = new Set<string>(); // refs written to since this supervisor started

/** Write the guest programs into the VM (idempotent; once per supervisor run). */
/** The guest-tools install as one shell script (heredocs, no secrets), so a
 *  create can fold it into the same round trip as the CA and net.env (S-03). */
export function guestToolsScript(): string {
  return (
    `mkdir -p ${config.guestToolsDir} && ` +
    `if [ ! -x ${config.guestRelayBun} ]; then echo "sadbox: root-owned Bun is missing at ${config.guestRelayBun} — rebuild the base image" >&2; exit 1; fi; ` +
    `chown root:root ${config.guestToolsDir} ${config.guestRelayBun} ${relayPath} ${connectPath} ${bridgePath} /usr/local/bin/sadbox-vault /usr/local/bin/git-credential-sadbox 2>/dev/null || true; ` +
    `cat > ${relayPath} <<'SADBOX_EOF'\n${RELAY_JS}SADBOX_EOF\n` +
    `cat > ${connectPath} <<'SADBOX_EOF'\n${CONNECT_JS}SADBOX_EOF\n` +
    `cat > ${bridgePath} <<'SADBOX_EOF'\n${guestBridgeProgram}SADBOX_EOF\n` +
    `cat > /usr/local/bin/sadbox-vault <<'SADBOX_EOF'\n${VAULT_SH}SADBOX_EOF\n` +
    `cat > /usr/local/bin/git-credential-sadbox <<'SADBOX_EOF'\n${GIT_CREDENTIAL_SH}SADBOX_EOF\n` +
    `chmod 755 ${config.guestToolsDir} ${config.guestRelayBun} /usr/local/bin/sadbox-vault /usr/local/bin/git-credential-sadbox && ` +
    `chmod 644 ${relayPath} ${connectPath} ${bridgePath} && git config --system credential.helper sadbox`
  );
}

/** A VM created before the base image shipped the root-owned Bun still has
 *  the agent's copy in /home/agent. Read the trusted copy out of the current
 *  base image with Docker and stream it in as root — never promote the
 *  agent-writable copy. */
async function repairLegacyRootBun(ref: string, timeoutMs?: number): Promise<void> {
  const proc = Bun.spawn(
    [dockerBin(), "run", "--rm", "--pull=never", "--network", "none", "--entrypoint", "cat", config.baseImage, config.guestRelayBun],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [bytes, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer().then((b) => new Uint8Array(b)),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0 || bytes.byteLength < 4 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    const why = stderr.trim() || (bytes.byteLength ? "not a Linux ELF binary" : "empty output");
    throw new Error(`no trusted root Bun in Docker image ${config.baseImage} (${why}) — rebuild the base image with \`sadbox update\` or rebuild the project`);
  }
  const script =
    `set -eu; d=${config.guestToolsDir}; mkdir -p "$d"; umask 022; ` +
    `tmp=$(mktemp "$d/.bun.XXXXXX"); trap 'rm -f "$tmp"' EXIT; ` +
    `cat > "$tmp"; if [ "$(id -u)" = 0 ]; then chown root:root "$tmp"; fi; chmod 755 "$tmp"; mv -f "$tmp" ${config.guestRelayBun}; trap - EXIT`;
  const r = await driver.execWithStdin(ref, script, bytes, { user: "root", timeoutMs: Math.max(timeoutMs ?? 0, 120_000) });
  if (r.exitCode !== 0) throw new Error(`could not copy the trusted Bun into the VM: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
}

export async function ensureGuestTools(ref: string, timeoutMs?: number): Promise<void> {
  if (installed.has(ref)) return;
  let r = await driver.exec(ref, ["sh", "-c", guestToolsScript()], { user: "root", timeoutMs });
  if (r.exitCode !== 0 && /root-owned Bun is missing/.test(r.stderr)) {
    try {
      await repairLegacyRootBun(ref, timeoutMs);
      r = await driver.exec(ref, ["sh", "-c", guestToolsScript()], { user: "root", timeoutMs });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new Error(`could not install guest tools: ${r.stderr.trim()}; ${why}`);
    }
  }
  if (r.exitCode !== 0) throw new Error(`could not install guest tools: ${r.stderr.trim()}`);
  noteGuestTools(ref);
}

/** The tools are on disk now (a combined provisioning script just wrote them). */
export function noteGuestTools(ref: string): void {
  installed.add(ref);
}

/** A VM was recreated under the same name: its filesystem is new. */
export const forgetGuestTools = (ref: string) => { installed.delete(ref); };

/** Start the proxy relay in a network-less VM, unless it is already running.
 *  Runs as root so the agent's own processes cannot take its place by accident. */
/** The relay start/restart as a shell script (bash; the caller picks the shell). */
function relayRunScript(restart: boolean): string {
  const sock = config.guestCarrierSocket, pid = `${sock}.pid`;
  // Stop whatever relay is running. The pidfile covers current relays; the
  // command-line match covers one started before the pidfile existed (an
  // upgrade across a supervisor restart), anchored so this shell cannot match.
  const stop =
    `p=$(cat ${pid} 2>/dev/null); ` +
    `if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then ` +
    `  kill "$p" 2>/dev/null; ` +
    `  for i in $(seq 40); do kill -0 "$p" 2>/dev/null || break; sleep 0.05; done; ` +
    `  kill -9 "$p" 2>/dev/null; ` +
    `fi; ` +
    `if command -v pkill >/dev/null 2>&1; then ` +
    `  pkill -f "^${config.guestRelayBun} ${relayPath} " 2>/dev/null || true; ` +
    `  pkill -f "^${config.guestBun} ${relayPath} " 2>/dev/null || true; ` +
    `  if command -v pgrep >/dev/null 2>&1; then ` +
    `    for i in $(seq 20); do ` +
    `      pgrep -f "^${config.guestRelayBun} ${relayPath} " >/dev/null 2>&1 || ` +
    `      pgrep -f "^${config.guestBun} ${relayPath} " >/dev/null 2>&1 || break; ` +
    `      sleep 0.05; ` +
    `    done; ` +
    `  fi; ` +
    `fi; ` +
    `rm -f ${sock} ${pid}; `;
  const start =
    // the child records its own pid, so the pidfile is the Bun process the
    // host will be talking to (setsid's pid is not necessarily that one)
    `setsid sh -c 'echo $$ > ${pid}; exec ${config.guestRelayBun} ${relayPath} ${config.guestProxyPort} ${sock} ${config.guestRelayIdle}' </dev/null >/dev/null 2>&1 & ` +
    `for i in $(seq 50); do [ -S ${sock} ] && exit 0; sleep 0.1; done; ` +
    `echo "relay did not start listening" >&2; exit 1`;
  // "Is it running" = "is the port answering" (matching on the process list
  // would match this very command line). Then wait until it accepts
  // connections — the caller uses it at once.
  return (
    `up() { (exec 3<>/dev/tcp/127.0.0.1/${config.guestProxyPort}) 2>/dev/null; }; ` +
    (restart ? stop : `if up; then exit 0; fi; ${stop}`) + start
  );
}

export function relayStartScript(): string {
  return relayRunScript(false);
}

export function relayRestartScript(): string {
  return relayRunScript(true);
}

export async function startGuestRelay(ref: string): Promise<void> {
  await ensureGuestTools(ref);
  const r = await driver.exec(ref, ["bash", "-c", relayStartScript()], { user: "root" });
  if (r.exitCode !== 0) throw new Error(`could not start the proxy relay in the VM: ${r.stderr.trim()}`);
}

/** Kill the VM's proxy relay and start it again from the current script, so a
 *  supervisor restart does not leave dead carriers in front of the fresh ones. */
export async function restartGuestRelay(ref: string, timeoutMs?: number): Promise<void> {
  await ensureGuestTools(ref, timeoutMs);
  const r = await driver.exec(ref, ["bash", "-c", relayRestartScript()], { user: "root", timeoutMs });
  if (r.exitCode !== 0) throw new Error(`could not restart the proxy relay in the VM: ${r.stderr.trim()}`);
}

/** Shell command that bridges stdin/stdout to a port on the guest's loopback. */
export const guestConnectCmd = (port: number) => `exec ${config.guestBun} ${connectPath} ${Math.trunc(port)}`;

// ---- the guest relay (A-02) ----
/** Where the relay listens in the VM (a unix socket only the agent can reach). */
export const guestBridgePath = () => config.guestBridgeSocket;

/** Start the guest relay if it is not running (bash; the caller picks the
 *  shell). The pidfile makes a second start a no-op instead of stealing the
 *  socket from the first — a relay the host is already dialling. */
export function bridgeStartScript(): string {
  const sock = config.guestBridgeSocket, pid = `${sock}.pid`;
  return (
    `mkdir -p $(dirname ${sock}) && ` +
    // older bridges were started with the agent's Bun; stop them before the
    // pidfile check so a legacy process cannot keep the stale socket alive
    `if command -v pkill >/dev/null 2>&1; then pkill -f "^${config.guestBun} ${bridgePath} " 2>/dev/null || true; ` +
    `  if command -v pgrep >/dev/null 2>&1; then for i in $(seq 20); do pgrep -f "^${config.guestBun} ${bridgePath} " >/dev/null 2>&1 || break; sleep 0.05; done; fi; ` +
    `fi; ` +
    `p=$(cat ${pid} 2>/dev/null); ` +
    `if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then ` +
    // running and listening: nothing to do (do not steal its socket)
    `  if [ -S ${sock} ]; then exit 0; fi; ` +
    // alive but not listening: a half-started relay, replace it
    `  kill "$p" 2>/dev/null; sleep 0.2; ` +
    `fi; ` +
    `rm -f ${sock} ${pid}; ` +
    // the child records its own pid, so the pidfile is the Bun process the
    // host will be talking to (setsid's pid is not necessarily that one)
    `setsid sh -c 'echo $$ > ${pid}; exec ${config.guestRelayBun} ${bridgePath} ${sock} ${config.guestBridgeMax}' </dev/null >/dev/null 2>&1 & ` +
    `for i in $(seq 50); do [ -S ${sock} ] && exit 0; sleep 0.1; done; ` +
    `echo "the guest relay did not start listening" >&2; exit 1`
  );
}

export async function startGuestBridge(ref: string): Promise<void> {
  await ensureGuestTools(ref);
  const r = await driver.exec(ref, ["bash", "-c", bridgeStartScript()], { user: "root" });
  if (r.exitCode !== 0) throw new Error(`could not start the guest relay in the VM: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
}
