# Outbound WebSocket validation (v0.7.11)

How to validate the outbound WebSocket feature on a real VM. The examples use
the `gasbyte` project on the Intel mini, whose supervisor is `~/.local/bin/sadbox
serve` under `~/Library/LaunchAgents/dev.sadbox.supervisor.plist`; the same steps
work on any host.

The feature is **off by default**. A project needs the host capability (enabled
in **Settings → Features**), a per-project grant, and a `ws` rule per
destination. Only `wss://` (TLS) is accepted.

> **v0.7.11 vs the next build.** v0.7.11 predates the Settings switch: on that
> build set `SADBOX_WS_EGRESS=1` in the launchd job (or the service
> environment) and restart, then skip to §2. The Settings toggle arrives with
> the next release (it is on `feature/websocket-flag-ui`); when that is
> installed, §1 below is the way, and the environment is only a veto/force.

## 0. Before you start: the update

The WebSocket feature lives in the supervisor, not in the guest image. Update
without rebuilding the base image:

```bash
sadbox update --no-image
```

### Does this stop running VMs or the work inside?

**No.** The update:

- replaces the supervisor binary atomically and restarts the supervisor
  (launchd on macOS, systemd on Linux);
- leaves running VMs running. vfkit/Cloud Hypervisor are started **detached**
  (`detached: true`, their own session), and the systemd unit uses
  `KillMode=process`, so a supervisor restart does not signal them;
- does not stop the guest agent, tmux, Claude/omp/opencode, or any command
  running inside the VM. Their processes and the VM disk are untouched;
- briefly drops the **browser terminal/editor** connections and pauses the
  egress proxy while the supervisor restarts. tmux and the agent keep running;
  reconnect the terminal, and expect a short network blip for anything the agent
  is doing at that moment.

`--no-image` skips the base-image rebuild. A rebuild would not stop existing VMs
either (they keep their own disks), but it takes CPU/disk and is unnecessary
here. If you want to choose the restart moment yourself, use
`--no-image --no-restart` and restart the supervisor later; the new binary only
takes effect after that restart.

This does **not** apply to Homebrew, Docker or source-checkout installs; there
`sadbox update` prints the install-specific instructions instead of replacing
the binary.

If the VM is in the middle of something network-sensitive, wait until it is idle
or use `--no-restart` and restart when convenient.

## 1. Enable the capability

> **On v0.7.11:** there is no Settings toggle yet. Add
> `SADBOX_WS_EGRESS=1` to `~/Library/LaunchAgents/dev.sadbox.supervisor.plist`
> under `EnvironmentVariables`, `launchctl kickstart -k gui/$(id -u)/dev.sadbox.supervisor`,
> and skip to §2. The steps below are for the build that includes the Settings
> switch.

Update the supervisor first (the feature is supervisor-side):

```bash
sadbox update --no-image
```

Then, in the UI:

1. Open **Settings → Features**.
2. Turn on **Outbound WebSockets** and confirm.
3. The row should read **saved**; `sadbox doctor` should show:

```text
outbound ws:  on (Settings → Features; N projects with a grant, 60 min max)
```

The setting is host-level and persists in `~/.sadbox/sadbox.db` (and its
backups); it survives updates and does not need a launchd edit or a restart.

Environment overrides are for deployments that need a hard guarantee:

- `SADBOX_WS_EGRESS=0` — hard off; the UI toggle is disabled and cannot
  override it.
- `SADBOX_WS_EGRESS=1` — forced on for existing/IaC setups; the UI shows
  “set by SADBOX_WS_EGRESS”.
- unset — the **Settings → Features** value decides (default off).

Changing an environment override does need a supervisor restart; changing the
setting in the UI is live.

## 2. Grant and rule

In the project’s **Network** panel:

1. **Outbound WebSockets** → **15m**. The grant is absolute, capped at 1 hour,
   and expires by itself.
2. For the first test, leave the rules empty. The first `wss://` handshake to a
   new host will prompt. The prompt shows `ws` and only 5/30/60-minute choices;
   approving creates a `ws` rule.
   - To pre-create it instead: **Rules** → allow, protocol **WebSockets**, host
     `ws.postman-echo.com`, 60 minutes. A `*` host is refused.

## 3. The client

Run this **inside the VM** (the guest has Bun). It does CONNECT through sadbox’s
proxy, TLS, the WebSocket handshake, sends one text frame, and prints what comes
back.

```bash
cat > /tmp/wstest.ts <<'EOF'
import net from "node:net";
import tls from "node:tls";
import { randomBytes } from "node:crypto";

const target = new URL(process.argv[2] || "wss://ws.postman-echo.com/raw");
if (target.protocol !== "wss:") { console.error("use wss://"); process.exit(2); }
const host = target.hostname, port = Number(target.port || 443);
const path = target.pathname + target.search;
const hostHeader = port === 443 ? host : `${host}:${port}`;
const proxy = new URL(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "http://127.0.0.1:7071");
const proxyPort = Number(proxy.port || 80);
const readUntil = (sock, marker) => new Promise((resolve, reject) => {
  let b = "";
  const on = (d) => { b += d.toString("latin1"); if (b.includes(marker)) { sock.off("data", on); resolve(b); } };
  sock.on("data", on); sock.on("error", reject);
});
const psock = net.connect(proxyPort, proxy.hostname);
await new Promise((res, rej) => { psock.once("connect", res); psock.once("error", rej); });
psock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${hostHeader}\r\n\r\n`);
const connected = await readUntil(psock, "\r\n\r\n");
if (!connected.startsWith("HTTP/1.1 200")) { console.error(connected.trim()); process.exit(1); }
const sock = tls.connect({ socket: psock, servername: host });
await new Promise((res, rej) => { sock.once("secureConnect", res); sock.once("error", rej); });
const key = randomBytes(16).toString("base64");
sock.write(`GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
  `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
let buf = Buffer.alloc(0);
const response = await new Promise((resolve, reject) => {
  const on = (d) => {
    buf = Buffer.concat([buf, d]);
    const i = buf.indexOf("\r\n\r\n");
    if (i !== -1) { sock.off("data", on); const h = buf.subarray(0, i + 4).toString("latin1"); buf = buf.subarray(i + 4); resolve(h); }
  };
  sock.on("data", on); sock.on("error", reject);
});
const status = response.split("\r\n")[0];
if (!status.includes(" 101 ")) { console.error(response.trim()); process.exit(1); }
console.log(status);
function frame(text) {
  const p = Buffer.from(text), mask = randomBytes(4);
  const head = p.length < 126 ? Buffer.from([0x81, 0x80 | p.length])
    : Buffer.from([0x81, 0x80 | 126, p.length >> 8, p.length & 255]);
  const out = Buffer.alloc(head.length + 4 + p.length);
  head.copy(out); mask.copy(out, head.length);
  for (let i = 0; i < p.length; i++) out[head.length + 4 + i] = p[i] ^ mask[i % 4];
  return out;
}
sock.write(frame("hello from sadbox"));
console.log("sent: hello from sadbox");
sock.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    if (buf.length < 2) return;
    let len = buf[1] & 0x7f, off = 2;
    if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    if (buf.length < off + len) return;
    const op = buf[0] & 0x0f, payload = buf.subarray(off, off + len);
    buf = buf.subarray(off + len);
    if (op === 1) console.log("received:", payload.toString());
    if (op === 8) { console.log("closed by the server"); process.exit(0); }
  }
});
setTimeout(() => { console.log("done (5s)"); sock.destroy(); process.exit(0); }, 5000);
EOF
bun /tmp/wstest.ts wss://ws.postman-echo.com/raw
```

The script uses the guest’s proxy (`127.0.0.1:7071`, or `HTTPS_PROXY`/
`HTTP_PROXY`), trusts the sadbox CA, and prints the 403 reason when the proxy
refuses. The first connection waits while the approval prompt is open in the UI.
If `ws.postman-echo.com` is unavailable, try `wss://echo.websocket.events`.

## 4. What to check

| Test | Expected |
|---|---|
| Grant off | 403 “outbound WebSockets are off for this project”; no prompt |
| Grant on, no rule | Approval prompt with `ws` and 5/30/60m; allow 5m → `101`, an echo, a `ws` rule appears |
| Network → Activity | a `ws` row with `101`, bytes and duration on close |
| Delete the `ws` rule | the open socket closes (`rule-gone`) |
| **Stop now** (revoke grant) | the socket closes (`grant-revoked`) |
| **Internet off** | the socket closes immediately (`cutoff`) |
| URL with `?token=abc123` | the log shows `?token=…` and a credential chip, never the value |
| `SADBOX_WS_URL_CREDENTIALS=block` in the plist, restart | the same URL is refused `credential-in-url` |
| A `ws` allow with host `*` | rejected by the API/UI |
| A handshake with a vault-injected secret | refused `secrets-need-fetch` (optional; needs a bound vault item and an `Authorization` header) |

The **Outbound WebSockets** row lists open sockets with bytes and a kill button.
`sadbox doctor` shows how many projects have a grant. A plaintext `ws://`
handshake is refused with a message telling you to use `wss://`.

## 5. After validation: 0.8.0?

If the tests pass and you want WebSockets on by default, 0.8.0 is the right
number. That is a code change in the flag definition, not just a tag:

```ts
// src/core/flags.ts — the wsEgress entry
default: true,   // on by default; the UI can turn it off per host, 0 is a hard off
```

Then update the README, plan and TODO wording, run the suite, and tag `v0.8.0`.
If it stays opt-in, the consistent number is `0.7.12`.
