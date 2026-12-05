# Outbound WebSockets — design and plan

**Status: implemented and released in v0.7.11; on by default from v0.8.0.** The
host capability is a setting in **Settings → Features**, with
`SADBOX_WS_EGRESS=0/1` as a deployment veto/force (see §4.1). The backend, proxy,
API, UI and tests are in place; the design below is the reviewed one; §10 records
the decisions.

## 1. The problem

Every project VM is network-less; its only way out is the egress proxy. That
proxy understands HTTP/1.1 and TLS (it MITMs with a per-host certificate), so
`https://` and SSE work. It does not understand an HTTP upgrade:

- the per-host `https.createServer` has only a `request` handler, so Node
  destroys the socket when a client sends `Upgrade: websocket`;
- upstream, `http.request` emits `'upgrade'` instead of calling the response
  callback for a `101`, and with no listener that socket is destroyed too.

The client therefore sees a reset, and **nothing is logged**, because the
request log is written when a response arrives. The only escape today is
`SADBOX_NETWORK=default` with the `container` driver (Apple's NAT: direct
internet, *rules not enforced*), which marks the project **not isolated**. The
`kvm` and `vz` drivers refuse any network but `none`
(`src/driver/kvm/index.ts:252`, `src/driver/vz/index.ts:267`), so on Linux the
gap cannot be worked around at all. Where it can, it is paid for by giving up
the product's security model.

The shortcut to avoid at all costs is a bare `server.on("upgrade", …)` that
splices to the internet before classification. That is a tunnel with no rules,
no approvals, no cutoff and no log.

## 2. Goals and non-goals

**Goals**

1. `wss://` from a project VM, through the same gate as an HTTPS request.
2. Authorization is **per destination and per protocol**: an HTTP allow does not
   authorize a socket; a socket allow does not authorize HTTP.
3. No socket outlives the rule or the project grant that opened it.
4. On by default from v0.8.0 (a host setting, with an env veto/force), with an
   explicit refusal — never a silent reset — when it is off.
5. Observable and revocable: every handshake logged, open sockets visible in the
   UI, one action closes them.
6. An agent inside the VM cannot expand its own access. Enabling the feature is
   a host-side action only.

**Non-goals for this cut**

- `ws://` (plaintext): refused with a clear message. The guest→proxy leg is not
  on a network for isolated VMs, so nothing is gained, and it would be a second
  plaintext egress path.
- WebSockets over project **links** (project↔project): outside this policy. A
  link is an operator-created raw CONNECT tunnel (`src/net/links.ts`) and already
  carries whatever the linked port serves; tightening links is separate work.
- WebSockets to the **vault host** or the **Claude token endpoint**: refused.
  The proxy answers those itself. This machine and the LAN keep HTTP's policy
  exactly — an exact host rule, no wildcard — so the same classification and
  tests apply.
- Inspecting, redacting or substituting inside frames. Only the handshake is
  scrubbed (see §6).
- Multiplexing sockets, HTTP/2 extended CONNECT (RFC 8441), permessage-deflate
  handling (headers pass through untouched).
- Permanent WS grants, and any change to `SADBOX_NETWORK=default`.

## 3. Threat model and guarantees

The agent in a VM is untrusted (it may be prompt-injected, or running code it
did not write). The proxy is the boundary.

| Threat | Control |
|---|---|
| Reach a host that is not allowed | Same classification as HTTP, including DNS resolution + address pinning, `mayReachSelf`, and the LAN rule check. |
| Reuse an HTTP approval/allow for a socket | `protocol` on rules (HTTP-only by default) and on approval keys. |
| Enable the feature from inside the VM | The deployment flag is env-only; the project grant and rules are set through the host API/UI, which a VM has no route to. |
| A socket outliving its authorization | Re-validation every second against the live rule and grant; close on expiry, delete, edit, cutoff, revoke. |
| Exfiltrate through an opaque channel | Nothing beyond what an allowed HTTPS host already permits; but frames are not inspected, so this is a documented residual (see §6). |
| Exhaust the supervisor with sockets | Per-project cap, idle timeout, and the grant's own expiry. |
| Hide activity | Handshake and close entries in the request log, `/api/perf` counters, and a socket list in the UI. |
| Cross-project access | The owner is the carrier/IP that opened the connection, exactly as for HTTP. |

## 4. Design

### 4.1 Control stack

```
SADBOX_WS_EGRESS=0/1        deployment — hard veto / forced on            env, optional
  └─ Settings → Features    host       — may this host carry WS at all?  setting, default on
       └─ ws_egress_until   project    — may this VM, until this instant? DB, capped, revocable
            └─ rule.protocol destination — this host/path, for ws?        per-rule, expiring
                 └─ approval the user said yes to this host               normal flow
                      └─ caps socket count + idle timeout                 runtime
```

The project grant is deliberately kept even though rules are protocol-scoped:
it is the one control an agent can never trigger, it gives an instant per-project
kill that leaves the rest of the network alone, and it means no automatic path
(`AGENT_HOSTS`, the provisioning window, a vault binding, a `host: "*"` rule
written before WS existed) can produce a WS grant by accident. The grant permits
*asking*; it never grants a destination.

### 4.2 Rule semantics

- `net_rules.protocol TEXT NOT NULL DEFAULT 'http'`, values `http | ws | any`.
- `matchRule()` matches when `r.protocol === "any" || r.protocol === req.protocol`;
  `evaluate()`'s request object gains an optional `protocol` defaulting to
  `"http"`, so every existing caller is unchanged.
- **Blocks are total.** A `block` matches every protocol; the column is stored
  as `any` and the selector is disabled for block rules. Narrowing a deny is a
  footgun — add a block for a host, then a socket slips past it — so it is not
  offered. Existing `action = 'block'` rows are migrated to `any`.
- **Allow rules** default to `http`, and existing allow rows stay `http` — that
  is the restriction we want. New rules default to `http`; the rule editor
  offers "HTTP", "WebSockets", "both".
- **Vault-derived allow rules** (`source: "vault"`) are HTTP-only. A binding must
  not silently open a socket; an operator can add an explicit WS rule, after
  which the existing binding still injects credentials at the handshake.
- **`AGENT_HOSTS`** auto-allow stays HTTP-only (explicit `protocol: "http"`).
- **The provisioning window (`inSetup`)** auto-allows HTTP only. A WS handshake
  during setup is refused; nothing in provisioning needs one.
- **A WS allow may not be `*`.** Exact hosts and `*.suffix` are accepted; a
  catch-all would undo the per-destination model — including `protocol: "any"`,
  which would otherwise be a wildcard WS allow. Blocks may be `*`.
- **A WS allow must have an expiry.** The editor offers 5 m / 30 m / 1 h, and the
  API caps it at `SADBOX_WS_MAX_MIN` from now; `createRule` refuses a permanent
  one. Otherwise a rule could outlive every grant and become a standing bypass
  that a later grant silently re-activates.
- Rule order is unchanged: an explicit block wins, then allow, then ask.

### 4.3 Project grant

- `projects.ws_egress_until INTEGER` — absolute epoch ms, `NULL` = off.
- Set through `PUT /api/projects/:id/network` (the endpoint that already carries
  `cutoff`), with `{ wsMinutes }` (`0` revokes, absent means unchanged). Clamped
  by `SADBOX_WS_MAX_MIN` (default 60 = 1 h), so a forgotten grant closes itself
  within the hour; a session that outlives it re-enables WebSockets. The
  capability itself is a host setting (**Settings → Features**, default on):
  `SADBOX_WS_EGRESS=0` is a hard off the UI cannot override, `SADBOX_WS_EGRESS=1`
  forces it on, and any other value is ignored. The API refuses to set a grant
  while the capability is off, logging the refusal.
- Stored absolutely, so a supervisor restart neither resets nor extends it.
- Enabling and revoking are logged as events (`net.ws.enable` / `net.ws.disable`);
  revoking also publishes an event, like the cutoff switch does, so the project's
  open sockets close immediately rather than at the next tick. Grant state rides
  the same live stream as `cutoff` (a new `ws` event), so the UI's countdown and
  socket list settle without polling.
- The grant is per project id, so it survives a rebuild (same project, new VM) and
  dies with the project.
- Cutoff wins over the grant, always.

### 4.4 Approvals

- `requestApproval()` gains an optional `protocol`; the pending key becomes
  `project|host|proto` (today it is `project|host` plus any `|cred:`/`|fetch:`
  suffix, `src/net/approvals.ts:40`), so an HTTP approval can never satisfy a WS
  handshake.
- The dialog names the protocol: *"Open a WebSocket to api.foo.com/realtime?"*,
  and shows the path with its query redacted (`?token=…`).
- WS durations: 5 m / 30 m / 1 h, never longer than the grant's remaining time;
  the rule's `expires_at` is the earlier of the two. No "once" (a socket needs a
  rule to revalidate against) and no "forever" (the grant is the cap) — an
  "until turned off" rule would quietly outlive every grant and become permanent.
- A WS handshake **never** raises a prompt when the project grant is off. It is a
  logged `403` with a UI hint instead, so a compromised agent cannot make the
  operator approve a channel by asking repeatedly.
- When the grant is on and no rule matches, the normal prompt appears; approving
  creates a `protocol: "ws"` rule with the chosen expiry.
- Revoking or expiring the grant also denies any WS approval still held (HTTP
  approvals are left alone).

### 4.5 The data plane

Refactor, then splice.

1. **Extract classification** from `makeHandler` (`src/net/proxy.ts:260`) into one
   function used by both paths, with no behaviour change:
   cutoff → vault/token/link special cases → `evaluate` → `resolveTarget` →
   `mayReachSelf` → LAN ask rule → approval → credential substitution → header
   rules. It returns `{ host, port, path, target, verdict, headers, creds }`.
   Existing tests must stay green before the upgrade path exists.
2. **Attach `'upgrade'`** to both server kinds: the per-host HTTPS servers
   (`:517`) and the plain HTTP server (`:832`). The handler recovers the owning
   project exactly as the request handler does: the ctx map that `toLoopback`
   fills (it carries `knownProject` for a network-less VM), falling back to the
   IP map for a legacy NAT VM; if neither identifies a project, refuse.
3. **Refuse early, with a log entry**, when: the host capability is off (env
   veto or Settings); the project
   is still provisioning (`inSetup`, where there is nobody to answer a prompt); the
   project grant is absent/expired; the request is plaintext `ws`; the per-project
   socket cap is reached (`429`); or the request fails the handshake checks in
   §4.5.1. Each refusal is a `net_requests` row with the reason.
4. **Authorize** the handshake through the extracted function with
   `protocol: "ws"`. Host and port are the per-host server's `Host` (validated
   against the CONNECT target in §4.5.1) and the origin-form path; the plain
   server refuses `ws` before this point. It refuses the vault host and the
   Claude token endpoint, and applies HTTP's destination policy unchanged: this
   machine only with a rule naming that exact host (`mayReachSelf`), the LAN under
   HTTP's existing rule (`*` becomes an ask; a `*.suffix` is a rule like any
   other), everything else by rule or approval. Only `decision === "allow"`
   proceeds. Credential substitution follows §6.2: a
   handshake that would inject a real value is refused rather than sent with a
   secret the response cannot protect. The secret check runs before the approval
   prompt, so nobody is asked to approve a handshake that cannot proceed.
5. **Dial upstream** with `http(s).request({ ..., headers, agent: false })` and
   listen for both `'upgrade'` (a real `101`) and the normal response callback.
   The headers are the validated, hop-by-hop-cleaned set from §4.5.1. On a real
   upgrade: write `HTTP/1.1 101` plus the upstream's raw headers to the client
   socket, after checking the response (§4.5.1), then write the client's `head`
   upstream and the upstream's `head` downstream, then `pipe` both ways. Do
   **not** follow a `3xx`; forward it to the client. Set keep-alive on the
   upstream. On any other response, forward it as a plain response and close. A
   handshake that hangs past the connect timeout is a `504` and a log row, not a
   silent reset.
6. **Count and log**: bytes each way, opened at, close reason, and the URL in the
   redacted form of §4.10 (with a fingerprint when anything was masked). Counting
   goes through a pass-through `Transform` in each pipe, not a `data` listener, so
   backpressure is preserved. The handshake row is inserted with status `101`; a
   `finishRequest(rid, …)` helper updates it on close with bytes/duration and
   publishes the update, so the live feed's row settles instead of staying "in
   progress". Perf counters: `ws.open`, `ws.refused`, `ws.close.<reason>`.
7. **Close cleanly**: either side ending destroys both; errors are logged once;
   no retry (a WS handshake is not idempotent).
8. **Header rules** apply to the application headers §4.5.1 forwards, request and
   response. Hop-by-hop headers are rebuilt from the validated values, not copied
   from the client; a rule that rewrites or removes `upgrade` / `connection` /
   `sec-websocket-*` breaks the handshake, which is the operator's choice and is
   visible in the log.

The inbound upgrade in `src/net/httpgate.ts:129` is the working shape for steps
5–7 (raw header write, head bytes, bidirectional pipe, error propagation); the
difference is that the outbound side must classify first.

#### 4.5.1 What counts as a WebSocket handshake

Read the request from `req.rawHeaders`, not the merged `req.headers`, because
duplicates have to be visible. Any failure is refused with a reason and a log
row, before dialing.

**Request**

- `GET`, HTTP/1.1, an origin-form target (`/…`); an absolute URL or `*` is not a
  handshake here.
- exactly one `Host`; normalised, its host equals the CONNECT host and its port
  (when given) equals the CONNECT port. This is what stops a CONNECT to an
  allowed name carrying a different destination in the headers, and makes the
  request log honest.
- exactly one `Upgrade` header, whose value is exactly `websocket` after trimming
  and lowercasing. No comma list, no `h2c`, no parameters.
- `Connection` is a comma list containing the `upgrade` token and not `close`.
- exactly one `Sec-WebSocket-Version: 13`; a wrong or missing version gets `426`.
- exactly one `Sec-WebSocket-Key`, a 24-character base64 value decoding to 16
  bytes.
- no body: no `Transfer-Encoding`, and `Content-Length` absent or `0`; no
  `Expect`.
- no duplicate `Host`, `Upgrade`, `Connection`, `Sec-WebSocket-Key` or
  `Sec-WebSocket-Version` (a duplicated security header is a smuggling attempt
  until proven otherwise).
- hop-by-hop headers are dropped (`proxy-connection`, `keep-alive`, `te`,
  `trailer`, `transfer-encoding`); `Connection` is rebuilt as `Upgrade` and
  `Upgrade` as `websocket`; everything else (cookies, auth, origin, subprotocol,
  extensions) is forwarded.
- a request that carries `Upgrade` but reaches the ordinary request handler
  instead (for example `Upgrade` without `Connection: upgrade`) is refused there,
  not forwarded as HTTP: an upstream that answers `101` would otherwise strand
  the client and bypass the splice checks.

**Response, before anything is spliced**

- status exactly `101`, `Upgrade: websocket`, and `Connection` containing
  `upgrade`. A `101` without those is not an upgrade: close it as `502` and log
  `bad-upgrade`.
- `Sec-WebSocket-Accept` equals `base64(sha1(key + 258EAFA5-E914-47DA-95CA-C5AB0DC85B11))`.
  A mismatch is `502`, reason `bad-accept`; otherwise a server that is not a
  WebSocket endpoint (or is confused) could hand the client a half-upgrade.
- no `Content-Length` or `Transfer-Encoding` on the `101`.
- a non-`101` response is forwarded to the client as an ordinary HTTP response
  and the connection is closed; it is never a splice.

This is deliberately stricter than the inbound gate, which fronts an app and can
accept any upgrade. Outbound, "any other upgrade" is a generic tunnel; only the
exact WebSocket handshake is spliced.

### 4.6 Continuous authorization

A time-limited *handshake* is not enough; the channel would outlive its
authorization. One sweeper every second, over the open sockets (a small number):

- recompute `evaluate(projectId, { host, path, method: "GET", protocol: "ws" })`
  and the project grant;
- if it is no longer `allow` **under the rule that opened the socket**, destroy it
  and log the reason (`rule-expired`, `rule-gone`, `rule-changed`, `grant-expired`,
  `grant-revoked`, `cutoff`, `idle`, `rate`, `volume`, `cap`).

The sweeper must never call `requestApproval()`. This single mechanism covers
rule expiry and deletion, grant expiry and revocation, and the cutoff switch,
with no per-socket timers to go stale. Deleting a rule also calls
`closeSocketsForRule(id)` from the rules module, so an operator revoking access
during an incident is immediate rather than up to a tick; the sweeper remains the
backstop for expiry. Cutoff additionally closes immediately, via the event it
already publishes (`src/net/cutoff.ts:27`) and the proxy can subscribe to
(`src/net/events.ts:46`), so the "internet off" switch is not a second slower.

Guarantee: **a socket never outlives its authorization by more than one sweeper
tick.** That is the property the tests assert.

### 4.7 Limits

- `SADBOX_WS_MAX_SOCKETS` (default 8, per project) — refuse with `429` and a log
  entry. Each socket holds one guest carrier for its life, so 8 leaves the relay's
  256-carrier budget and the HTTP path room.
- `SADBOX_WS_RATE_KBPS` (default 2048, i.e. 2 MB/s, per socket) — the average
  over a few seconds; above it the socket is closed with reason `rate` rather
  than throttled, so an opaque channel cannot be a bulk transport.
- `SADBOX_WS_MAX_MB` (default 512, per socket) — total bytes each way; above it
  the socket is closed with reason `volume`.
- `SADBOX_WS_IDLE_MS` (default 30 min) — no bytes either way, close.
- No re-resolution for the life of a socket: the address is pinned at the
  handshake, as for HTTP.
- The grant's cap (1 h) bounds socket lifetime, and a WS rule cannot be
  permanent, so there is no standing rule for a later grant to re-activate. A
  session that outlives the grant re-enables WebSockets; the panel's countdown
  makes that visible, and the close reason is `grant-expired`.
- `SADBOX_WS_UPSTREAM_CA` (unset) adds a private CA to the system roots for the
  upstream leg; verification is never disabled. The integration test uses it.

### 4.8 UI

- **Network panel**, next to the cutoff switch: *Outbound WebSockets — Off · On
  for 15 m / 30 m / 1 h · on until 14:32 (2 open)*, with **Stop now**. Enabling
  explains what is and is not protected (handshake scrubbed, frames not). When
  the host capability is off, the row links to **Settings → Features** instead of
  naming an environment variable.
- **Open sockets** list: host, path, rule, age, bytes in/out, **Kill**.
- **Rules**: protocol badge on each row; selector in the rule editor, which
  requires an expiry for a WS allow and disables the selector for blocks; approval
  dialog shows the protocol.
- **Request log**: `ws` badge on handshakes; the path shown without its query; the
  row is updated on close with the duration, bytes and close reason instead of a
  second row.
- **Project summary**: WS state beside the network cutoff state.
- **`sadbox doctor`**: prints the capability flag and how many projects have an
  active grant, so an operator can see the feature is off without reading env.

### 4.9 API

- `PUT /api/projects/:id/network` — `{ wsMinutes }` (`0` revokes; absent means
  unchanged), returns `{ wsUntil }`; the field is absent when the deployment flag
  is off.
- `GET /api/projects/:id/ws` — open sockets (id, host, path, rule, opened, bytes).
- `DELETE /api/projects/:id/ws/:socket` — kill one; `DELETE …/ws` — kill all.
- Project rules `POST` (`src/api/http.ts:447`) and global rules (`:581`) accept
  `protocol` (ignored for blocks; the server forces `any`).
- Details (`GET /api/projects/:id`) include `ws: { available, until, sockets }`
  beside `cutoff`/`isolated`, where `available` is the deployment flag.

### 4.10 URLs, queries and tokens

A WebSocket URL often carries a credential: `?token=…`, `?apikey=…`,
`?X-Amz-Signature=…`, or a session id in a path segment. The proxy sees it once,
at the handshake; the upstream, its logs and the app's own output may see it too.
The aim is to keep it out of *our* copies without rewriting the wire.

- **Classification still sees the raw URL.** Rules match the path as today; the
  handshake is forwarded unchanged.
- **The log stores a redacted form.** For a WS handshake, `redactUrl()` keeps the
  path and every parameter name and replaces **every query value** with `…` — an
  unrecognised parameter name is not a reason to trust its value. A path segment
  that looks like a credential (a known credential-ish name, or at least 20
  characters and high-entropy) is masked: `/ws/<redacted>`.
- **Flagging is separate from masking.** `url_secret_params` names only the
  values that look credential-like (`token`, `access_token`, `api_key`, `apikey`,
  `key`, `secret`, `sig`, `signature`, `auth`, `session`, `password`, `jwt`,
  `X-Amz-*`, `X-Goog-*`, or high entropy), so a plain `?v=1` is masked without a
  warning. The request row and the approval dialog show *URL carries credentials:
  token* next to the redacted URL.
- **A fingerprint, not the value.** When anything is masked, the row stores
  `url_fp`: the first 12 hex of an HMAC-SHA256, keyed by a value derived from the
  data-dir master key, over the masked query values and path segments. The same
  credential — to any host — yields the same id, so reuse can be spotted; the
  value cannot be recovered, and the id means nothing on another install.
- **The approval prompt always uses the redacted URL.** The rule editor warns that
  a rule's path is stored and displayed as written.
- **Redaction happens before the row is inserted or published**, so the live feed
  never carries the raw URL either.
- **Optional refusal.** `SADBOX_WS_URL_CREDENTIALS=warn|block` (default `warn`).
  `block` refuses a handshake whose URL carries a credential-like value (reason
  `credential-in-url`) for deployments that require header auth. Warn is the
  default because several realtime services require the token in the query.

This does not stop the value reaching the upstream (it must), the VM's own
process list, or the app's logs. It stops the supervisor from becoming another
copy of it.

## 5. Data model and migration

- `ALTER TABLE net_rules ADD COLUMN protocol TEXT NOT NULL DEFAULT 'http'`.
  There is no migration table; additions follow the pattern used for `secrets`
  and `net_header_rules` (`src/db.ts:174`, `:277`): a `PRAGMA
  table_info(net_rules)` check, then the ALTER in the `!has` branch. In that
  same branch run `UPDATE net_rules SET protocol = 'any' WHERE action = 'block'`
  — once, when the column first appears, so a deny keeps its original meaning.
- `ALTER TABLE projects ADD COLUMN ws_egress_until INTEGER` — the existing
  column loop at `src/db.ts:105-127` already has the check; add one entry.
- `ALTER TABLE net_requests ADD COLUMN protocol TEXT` (NULL on old rows) so the
  log can distinguish a handshake without changing `scheme`; same guarded ALTER.
- `ALTER TABLE net_requests ADD COLUMN url_fp TEXT` and `url_secret_params TEXT`
  (JSON array of the parameter names that looked credential-like, or `["path"]`),
  both NULL when nothing was masked; same guarded ALTER.
- `NetRule` gains `protocol`; `SELECT *` (`src/net/rules.ts:54`) picks it up.
  `createRule()` gains `protocol?: "http" | "ws" | "any"` (default `http`).
- No `SCHEMA_VERSION` bump: the DDL block (`src/db.ts:447`) is for fresh
  databases; these are additive ALTERs guarded per column, as for `net_cutoff`
  and `cpus`.

## 6. What is not protected

The controls bound *where* a socket may go and *for how long*. They do not make
its bytes safe, and they cannot see a decision the protocol makes after the
handshake. This is the honest list, with the control or the decision that answers
each item.

### 6.1 Content the proxy does not see

| Not protected | What it means | Answer |
|---|---|---|
| Frame bodies | A real value echoed back in a frame is not scrubbed; a placeholder in a frame is not substituted; a body swap or a response header rule does not apply. | Keep real secrets out of the handshake (§6.2). Text-frame scanning is possible but partial — binary, compressed and fragmented frames escape it — and is not worth it in this cut. |
| Query strings | WebSocket URLs commonly carry `?token=…`. The request log and the approval prompt would otherwise persist it. | §4.10: every query value is masked in the log and approval; credential-like ones are flagged and fingerprinted; `warn` by default, `block` optional. |
| Path tokens | `/ws/<session>` is also common. | §4.10 masks a credential-like segment and keeps the fingerprint. A value in an unrecognised shape, or in a parameter name, can still appear; the log is a local plaintext table and keeps 7 days by default (`SADBOX_NET_LOG_DAYS`). |
| Multiplexed topics | One authorized socket can carry every topic the app multiplexes (GraphQL subscriptions, MQTT). A path rule is as coarse as the socket. | Documented. Finer control means separate sockets on distinct paths; the proxy cannot read the application protocol. |

### 6.2 Injected secrets are refused

A handshake could receive a vault substitution or a secret-backed header rule, as
any HTTPS request can. But the response cannot be scrubbed: a service that echoes
the credential — a welcome frame, an error, a debug channel — hands it to the VM,
which can then send it anywhere it is allowed. Under HTTPS the redactor catches
the plain form; under WS nothing does.

**Decision: a WS handshake never carries a proxy-injected secret.** If a header
would resolve from a vault item or a secret-backed header rule, the handshake is
refused with `secrets-need-fetch`, and the log names the item and the host. The
app can obtain the value through a fetch grant, which is an explicit "this value
lives in the VM" decision. A literal value the app already holds is still sent
(it is not the proxy's secret), but it is visible to the upstream and can be
echoed; the operator chose that.

A placeholder with no binding is refused too, not held for approval, so an agent
cannot make the operator bind a secret to a WS host by asking. Text-frame
scanning was considered and rejected: it needs `permessage-deflate` stripped,
client frames unmasked and buffered, and it still misses binary and fragmented
frames. A refusal is a boundary; a partial scrub is a promise that cannot be
kept.

### 6.3 Decisions made once, at the handshake

- **Path and port.** Rules match the handshake path; the port is whatever the
  CONNECT target says, and rules do not constrain ports (already true for HTTPS).
  A rule for `api.example.com` also covers `api.example.com:8443`. A `port` on
  rules is separate work.
- **One socket, one authorization.** Everything after `101` is outside policy; a
  rule cannot be narrowed per message.
- **No redirects followed.** A `3xx` is forwarded to the client, which starts a
  new connection that is classified from scratch.
- **Only `Upgrade: websocket` is spliced.** `h2c`, `SPDY` or any other token is
  refused before dialing; otherwise the feature is a generic tunnel. The
  handshake must be a `GET` over HTTP/1.1 with a `Connection: upgrade` token and
  no body.
- **A WS allow may not be `*`.** Exact hosts and `*.suffix` are accepted; a
  catch-all — including `protocol: any` — would undo the per-destination model.
  Blocks may be `*`.

### 6.4 Resources and abuse

- **Guest carriers.** Each socket holds one carrier for its life (the guest relay
  is one connection per carrier). The default cap is 8 per project, well under
  `SADBOX_PERSISTENT_RELAY_MAX` (256), so HTTP traffic keeps room.
- **Bandwidth.** `SADBOX_WS_RATE_KBPS` (2 MB/s) and `SADBOX_WS_MAX_MB` (512 MB
  per socket) bound both the cost and what an opaque channel can move; the
  `volume` close reason is the lifetime cap.
- **Approval fatigue.** A new host prompts, but the pending key is per
  project|host|protocol, so reconnects coalesce, and the grant bounds the window
  in which prompts can appear at all.
- **Fan-out.** Sockets are capped per project; each costs a carrier, an upstream
  socket and supervisor memory.

### 6.5 Platform caveats

- **Legacy NAT projects** (`SADBOX_NETWORK=default`, `container` driver only)
  bypass rules entirely and are already marked *not isolated*; WS support does
  not change them, and the `kvm`/`vz` drivers cannot be configured that way.
- **Wall clock.** Deadlines are absolute in the DB, so a backward clock step can
  extend a grant until the next restart. An in-process monotonic deadline would
  remove that; it is a hardening note, not a requirement.
- **An allowed host is an allowed host.** A relay, paste or storage service can
  move data through an allowed socket. The controls bound *where*, not *what*.
- **Agent-triggered approvals** remain possible once the grant is on (a new host
  prompts). Same trade-off as HTTP; the grant is the boundary on when.

## 7. Test plan

Unit:

- `matchRule` matrix: HTTP rule denies WS, WS rule denies HTTP, `any` allows both;
  blocks with `any`.
- `createRule` rejects `action: "allow", protocol: "ws"` (and `protocol: "any"`)
  with `host: "*"`, and rejects a ws allow with no `expires_at` or one beyond
  `SADBOX_WS_MAX_MIN`.
- `redactUrl` masks every query value, masks a high-entropy path segment, keeps
  every parameter name, flags the credential-like ones, and fingerprints the
  masked values with the install key; the approval display uses it.
- Approval keys include the protocol; an HTTP approval cannot resolve a WS one.
- Grant clamp and refusal when the host capability is off (env veto or Settings).
- `NetRule` migration: a pre-existing block becomes `any`, an allow stays `http`.
- The sweeper decision function (`revalidate(now)`) returns the right close reason
  for expiry, delete, change, grant expiry, cutoff.

Integration (a real proxy over TCP, following `src/net/cutoff.test.ts`):

- Start a TLS WS echo upstream bound to the host's LAN address (loopback is
  refused by design), with a certificate signed by a test CA passed as
  `SADBOX_WS_UPSTREAM_CA`; create an exact `ws` rule for that address and drive a
  real CONNECT → TLS → handshake → frame through the proxy, then delete the rule
  and watch the socket close. If the machine has no non-loopback address, the
  test skips with a message, as the driver ITs do.
- Refused: flag off, no grant, expired grant, HTTP-only rule, plaintext `ws`,
  vault host, a self address with only a wildcard rule, cap reached, a
  non-`websocket` `Upgrade` token
  (`h2c`), a POST handshake, `Host`/port different from the CONNECT target, a
  duplicated `Upgrade`/`Sec-WebSocket-Key`, a wrong `Sec-WebSocket-Version`, a
  handshake with a body, HTTP/1.0, and an `Upgrade` header on a request that
  reaches the ordinary handler (no `Connection: upgrade`) — each with a log row
  and reason.
- A `101` whose `Sec-WebSocket-Accept` does not match the key is not spliced and
  is logged `bad-accept`.
- A WS allow with `host: "*"` is rejected by the API, including `protocol: "any"`;
  exact and `*.suffix` are accepted. A WS to a link host is not tested here: it is
  carried by `carryLink` before the upgrade handler and is outside this policy.
- A handshake that would inject a vault value or a secret-backed header is refused
  with `secrets-need-fetch`, and an unbound placeholder is refused rather than
  prompting for a binding.
- A WS rule created by an approval expires no later than the grant's `ws_until`.
- The handshake row and the approval prompt show `?token=…`, not the value, when
  the URL carries a query; `url_fp` is set and the row carries the parameter name.
  With `SADBOX_WS_URL_CREDENTIALS=block`, the same handshake is refused
  `credential-in-url`.
- Allowed: grant + rule; bytes flow both ways; the handshake row says `101` and is
  updated on close.
- Eight sockets plus ordinary HTTP traffic still work (carrier accounting).
- The rate cap closes a socket that streams above `SADBOX_WS_RATE_KBPS`, with
  reason `rate`.
- Continuous authorization: allow, then expire the rule (or set the grant into the
  past, or flip cutoff) and assert the socket is closed within ~2 s, with the
  right reason.
- Per-project isolation: project A's grant and rule do not affect B.
- Socket cap and idle timeout.
- Restart: the grant is absolute, so one that has not expired still applies after a
  fresh `startProxy()`, and one that has expired does not; open sockets are lost
  with the process.

Tests set the `wsEgress` flag (via `setFlag`) and `config.wsMaxMin`, `config.wsMaxSockets`,
`config.wsIdleMs`, `config.wsRateKbps` and `config.wsUrlCredentials` directly and
restore them afterwards, the way the proxy tests already set `config.proxyPort`
(the env is read when `src/config.ts` loads).

Regression: the existing `proxy.test.ts`, `rules.test.ts`, `cutoff.test.ts`,
`credentials.test.ts` and `forwards.test.ts` must pass unchanged (except where the
approval/rule shape deliberately grew).

## 8. Work breakdown

1. **`fix/websocket-refusal`** — independent, ship first: `'upgrade'` handlers that
   log and answer `403` with a reason ("outbound WebSockets are off / not
   supported"), never dial. No data plane, no schema. Removes the silent reset and
   the "sadbox is flaky" impression.
2. **`feature/websocket-rules`** — the `protocol` column and migration, `evaluate`
   and `matchRule`, vault/agent/setup exclusions, API + rule-editor badge/selector,
   unit tests. Still no data plane.
3. **`feature/websocket-egress`** — classification extraction, upgrade path, grant
   table/API/UI, approvals, sweeper, logging/metrics, socket list, integration
   tests, docs. Host capability in Settings (default on), env veto/force.
4. **Docs** — README egress/limitations, this plan, `TODO.md` item, `ROADMAP.md`
   backlog line.

2 and 3 can share a branch but should be separate commits (and ideally separate
PRs) so the rule-engine change is reviewed on its own.

## 9. Rollout

- Merge 1 and cut a patch release; the only visible change is a clear refusal.
- 2 and 3 land with the capability off in Settings by default; the code is
  unreachable until an operator enables it.
- Enable it on one machine, exercise the test matrix above (including the manual
  Linux/KVM run in `TODO.md`), then document how to turn it on.
- Decide later whether the flag should default on once it has a release of soak
  time; the protocol-scoped rules mean enabling it does not widen any existing
  allow.

## 10. Decisions

Taken while designing this, before the draft:

| Decision | Choice |
|---|---|
| Default state | On by default from v0.8.0 (host setting in Settings → Features; env 0/1 veto/force); each destination is still opt-in per rule. |
| Granularity | A `protocol` on rules (host, path, expiry), not a project-wide bypass. |
| Project grant | Kept, as the second gate and the one control an agent cannot trigger. |
| Socket lifetime | Continuous re-authorization; a socket is closed within one sweeper tick of losing its rule or grant. |
| Grant cap | 1 h by default (`SADBOX_WS_MAX_MIN=60`); a longer session re-enables. |
| Handshake | `GET`, HTTP/1.1, no body, `Connection: upgrade`, `Upgrade: websocket` only, `Host` matching the CONNECT target, a valid `Sec-WebSocket-Accept`; see §4.5.1. |
| Destinations | A WS allow is never `*`; exact or `*.suffix` only, always with an expiry. Blocks may be `*`. This machine needs an exact-host rule; the LAN keeps HTTP's rule. |
| Secrets | Never proxy-injected on a WS handshake; a vault or secret-backed header refuses with `secrets-need-fetch`; use a fetch grant. |
| URL credentials | Redacted in logs and approvals, fingerprinted, flagged; `SADBOX_WS_URL_CREDENTIALS=warn` by default, `block` optional. |
| Sockets | 8 per project by default, one guest carrier each, with a byte-rate and a 512 MB total cap. |
| Enabling | Host UI (Settings → Features) or API only, with env veto/force. A WS handshake never prompts while the project grant is off. |
| Plaintext | `ws://` refused in this cut. |

Still open:

1. **WS approval durations** — 5 m / 30 m / 1 h is the proposal; no "once" and
   no "forever" as above.
2. **Does a WS rule honor `method`?** A handshake is always `GET`; the editor
   should hide the method field for WS rules rather than let it look meaningful.

## 11. Alternatives considered

- **A project-wide bypass (the first draft of this idea).** Simplest to build,
  but every host already allowed for HTTP would silently gain an opaque,
  uninspectable channel. A forgotten grant would be a wide hole, and the "off by
  default" claim would rest on one toggle instead of the rule engine.
- **Per-connection approval with no project grant.** Reuses the existing prompt,
  but lets the agent decide when the operator is asked; repeated reconnects are
  approval fatigue and a social-engineering surface. It also has no operator-level
  way to say "not this project".
- **A raw upgrade pipe with classification skipped.** Fast to write, and exactly
  the hole the proxy exists to prevent.
- **A splice for any HTTP upgrade.** The inbound gate (`httpgate`) does this
  because it fronts an app; outbound it would turn the proxy into a generic
  tunnel for `h2c` and anything else. Only `websocket` is accepted.
- **Time-limited rules without continuous re-validation.** Only limits *starting*
  a socket; the channel outlives the rule. Rejected as the main guarantee.
- **Permanent WS rules with no grant cap.** No safety valve if a rule is
  forgotten; the 1 h ceiling is what makes the time box real.

## 12. Risks

### 12.1 Security risk register

Severity is about what it would cost the isolation model, not how likely it is.

| Risk | Severity | Control |
|---|---|---|
| A non-WebSocket upgrade (`h2c`, SPDY) becomes a generic tunnel | High | §4.5.1: exactly one `Upgrade: websocket`, strict parse; anything else refused |
| Request smuggling via duplicate or ambiguous headers, or a handshake body | High | raw-header validation, one each of the security headers, no body, hop-by-hop stripping |
| A `101` from something that is not a WebSocket endpoint | High | verify `Sec-WebSocket-Accept`; otherwise `502`, never splice |
| An injected secret is echoed back in a frame | High | §6.2: never inject; a fetch grant instead |
| A catch-all WS allow undoes per-destination control | High | `*` rejected for a ws allow |
| A socket outlives its rule, grant or the cutoff | Medium | 1 s sweeper plus immediate close on delete/revoke |
| A credential-bearing URL is persisted in the log or UI | Medium | §4.10 redaction, fingerprint, flag; optional `block` |
| Carriers, fds or bandwidth exhausted from inside a VM | Medium | 8 sockets, rate cap, idle timeout |
| The operator approves a host or channel they did not intend | Medium | protocol-specific prompt, redacted URL, warning in the enable dialog |
| A regression in the shared classification path | High | mechanical extraction first, existing tests, staged rollout |
| Legacy NAT projects bypass policy entirely | Low | already marked *not isolated*; documented |

### 12.2 Implementation risks

- The classification refactor touches the hottest security path. Mitigation:
  extract mechanically first, keep every existing test green, and only then add a
  caller.
- Node's upgrade plumbing (head bytes, half-close, a `101` with a body, TLS socket
  lifetime) has edge cases; the `httpgate` implementation and a real-socket test
  are the guard.
- Approval UI changes can regress HTTP approvals; the key change must be covered
  by a test that an HTTP approval still works.
- Migration of block rules is a one-shot write; it runs only when the column is
  added, and is covered by a test on a copy of the schema.
