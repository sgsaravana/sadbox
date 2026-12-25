// The egress proxy every project VM routes through. A raw net server catches
// CONNECT itself (Bun's http server never fires 'connect'), MITM-terminates TLS
// with a per-host cert (Bun's SNICallback is broken, so one static-cert https
// server per host), and pipes the decrypted stream through a loopback into that
// server for HTTP parsing. Requests are then filtered, header-rewritten, logged
// live, and held for approval when no rule matches (block-by-default).
//
// Two hard-won gotchas, both proven in spikes:
//   * never call socket.resume() by hand after CONNECT — pipe() resumes the
//     source; a manual resume races ahead and drops the client's ClientHello.
//   * openssl must run async (Bun.spawn); a sync spawn blocks the event loop
//     and deadlocks the handshake it is minting a cert for.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { Transform } from "node:stream";
import dns from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { mkdirSync, rmSync, chmodSync, readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { config, runDir } from "../config";
import { perfCount, perfTime } from "../perf";
import { guestToolsScript, noteGuestTools, relayStartScript, restartGuestRelay, startGuestRelay } from "./guest";
import { db } from "../db";
import { logEvent } from "../db";
import { getDriver } from "../driver";
import { ensureCA, certificateForHost, leafKey, caCertPem, caReady, premintHost } from "./ca";
import { canonicalHost, evaluate, applyHeaders, headerRuleInjectsSecret, secretHeaderRuleNeedsHttps, type Verdict } from "./rules";
import { ipv6Bytes } from "./host";
import { normalizeRequestPath } from "./path";
import { requestApproval } from "./approvals";
import { inSetup } from "./setup";
import { repeatableGuestExec } from "../core/guestops";
import { recordRequest, finishRequest, startRequestLog, type RequestEntry } from "./events";
import { bodyRedactor, redactResponse, substituteRequest, swapsBodies, textualType, type SwapBody, type SwapResult } from "./credentials";
import { CUTOFF_MESSAGE, isCutOff } from "./cutoff";
import { serveVault, VAULT_HOST } from "./vaultfetch";
import { answerTokenRequest, CLAUDE_LOGIN_NAME, isClaudeTokenRequest } from "./claudeoauth";
import { carryLink, linkTarget } from "./links";
import { viteAllowedHostsEnv } from "./routes";
import { wsEgressEnabled } from "../core/flags";
import { wsGrantActive } from "./wsgrant";
import { redactUrl, type RedactedUrl } from "./wsurl";
import { registerSocket, countSockets, allSockets } from "./wsregistry";

const driver = getDriver();
// local copy of core/projects' refFor to avoid a proxy<->projects import cycle
const refFor = (name: string) => `sadbox-${name}`;

// Upstream keep-alive: a page load or a git fetch opens many connections to
// one host; reusing them saves a handshake each (Q-10). An idle socket the
// upstream closes is retried once (see `send`).
const agentOptions = { keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 64, maxFreeSockets: 16, timeout: 60_000 } as const;
const httpAgent = new http.Agent(agentOptions);
const httpsAgent = new https.Agent(agentOptions);

// ---- guest IP -> project, refreshed from the driver ----
let ipMap = new Map<string, { id: string; name: string }>();
let ipMapAt = 0;
let ipMapLoading: Promise<void> | null = null;

const ipMapRows = () => db.query<{ id: string; name: string }, []>(
  "SELECT id, name FROM projects WHERE state != 'destroyed'").all();

/** One refresh at a time: a burst of connections from a VM used to start a
 *  `driver.list()` per connection (Q-09 #7). */
async function refreshIpMap(): Promise<void> {
  if (ipMapLoading) return ipMapLoading;
  ipMapLoading = (async () => {
    const live = await driver.list().catch(() => []);
    const rows = ipMapRows();
    const byRef = new Map(rows.map((p) => [refFor(p.name), p]));
    const m = new Map<string, { id: string; name: string }>();
    for (const info of live) {
      if (!info.address) continue;
      const p = byRef.get(info.ref);
      if (p) m.set(info.address, p);
    }
    ipMap = m;
    ipMapAt = Date.now();
  })().finally(() => { ipMapLoading = null; });
  return ipMapLoading;
}

async function projectForIp(ip: string): Promise<{ id: string; name: string } | null> {
  const norm = ip.replace(/^::ffff:/, "");
  if (Date.now() - ipMapAt > 10_000) await refreshIpMap().catch(() => {});
  let p = ipMap.get(norm);
  if (!p) { await refreshIpMap().catch(() => {}); p = ipMap.get(norm); }
  return p ?? null;
}

// ---- loopback context (which decrypted connection belongs to which client) ----
// projectId is set when the client came in over that project's own socket (a
// network-less VM); legacy VMs on a real network are identified by source IP.
type Ctx = { scheme: "http" | "https"; clientIp: string; projectId?: string; connectHost?: string; connectPort?: number };
const ctxByPort = new Map<string, Ctx>();

/** Split "host", "host:port" or "[v6]:port" — `def` when no port is given. */
function splitHostPort(s: string, def: number): { host: string; port: number } {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) ?? /^([^:]*)(?::(\d+))?$/.exec(s);
  if (!m) return { host: s, port: def };
  return { host: m[1], port: m[2] ? Number(m[2]) : def };
}

// ---- where a request may go ----
// The proxy runs on the host, so "any address" would include the host itself
// and the network it sits on. Targets are therefore classified by the address
// they actually resolve to (not the name the VM asked for), and the connection
// is then made to that same address, so a name cannot resolve one way for the
// check and another way for the connect.
//   self    — this machine (loopback, any of its interfaces): only an allow
//             rule naming exactly that host may open it (never "*" or "*.x"),
//             and loopback plus sadbox's own ports stay closed.
//   private — LAN / link-local ranges: only with a rule naming that host;
//             a catch-all "*" rule or the setup window does not cover them.
//   public  — everything else: ordinary rules.
type Reach = "self" | "private" | "public";

function ownAddresses(): Set<string> {
  // interfaces change rarely (a VPN comes up, Wi-Fi switches); 30 s is short
  // enough to notice and long enough to skip the scan per request
  if (ownCache && Date.now() - ownCache.at < 30_000) return ownCache.value;
  const s = new Set<string>();
  for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) s.add(canonicalHost(i.address));
  ownCache = { at: Date.now(), value: s };
  return s;
}
let ownCache: { at: number; value: Set<string> } | null = null;

const ipv4Text = (b: number[]) => `${b[0]}.${b[1]}.${b[2]}.${b[3]}`;
const mappedV4 = (b: number[] | null): string | null =>
  b && b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff ? ipv4Text(b.slice(12)) : null;

/** An address without brackets, a zone suffix or an IPv4-mapped IPv6 prefix. */
function bareAddress(addr: string): string {
  const c = canonicalHost(addr);
  return mappedV4(ipv6Bytes(c)) ?? c;
}

function isLoopbackV4(a: string): boolean {
  if (!net.isIPv4(a)) return false;
  const x = Number(a.split(".")[0]);
  return x === 127 || x === 0;
}

function isLoopbackV6(b: number[]): boolean {
  return b.every((x, i) => (i === 15 ? x <= 1 : x === 0));
}

/** Loopback/unspecified: the supervisor's own listeners live here. */
function isLoopback(a: string): boolean {
  const c = canonicalHost(a);
  if (net.isIPv4(c)) return isLoopbackV4(c);
  const b = ipv6Bytes(c);
  if (!b) return false;
  if (isLoopbackV6(b)) return true;
  const v4 = embeddedV4(b);
  return v4 !== null && isLoopbackV4(v4);
}

function embeddedV4(b: number[]): string | null {
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const mapped = mappedV4(b);
  if (mapped) return mapped;
  if (zero(0, 12)) return ipv4Text(b.slice(12)); // IPv4-compatible
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) return ipv4Text(b.slice(12)); // IPv4-translated
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return ipv4Text(b.slice(12)); // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return ipv4Text(b.slice(2, 6)); // 6to4
  return null;
}

function classifyV4(a: string, own: Set<string>): Reach {
  if (own.has(a) || isLoopbackV4(a)) return "self";
  const [x, y] = a.split(".").map(Number);
  if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)) return "private";
  if ((x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127)) return "private"; // link-local, CGNAT
  return "public";
}

export function classifyAddress(addr: string, own: Set<string> = ownAddresses()): Reach {
  const a = canonicalHost(addr);
  if (own.has(a)) return "self";
  if (net.isIPv4(a)) return classifyV4(a, own);
  const b = ipv6Bytes(a);
  if (!b) return "public";
  if (isLoopbackV6(b)) return "self";
  const v4 = embeddedV4(b);
  if (v4) return classifyV4(v4, own);
  if ((b[0] & 0xfe) === 0xfc) return "private"; // unique-local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return "private"; // link-local
  return "public";
}

const REACH_RANK: Record<Reach, number> = { public: 0, private: 1, self: 2 };

/** Resolve a target and classify it by the most sensitive address it maps to.
 *  `loopback` is true when any of its addresses is loopback (or unspecified).
 *  A result is cached for a short time (Q-09): the address that was classified
 *  is the address the connection is made to, so a cached answer cannot open a
 *  different destination than the one that was checked. */
const DNS_TTL_MS = 30_000;
const DNS_MISS_TTL_MS = 15_000; // negative answers too, or a dead name is re-asked per request
const dnsCache = new Map<string, { at: number; result: { address: string; reach: Reach; loopback: boolean } | null }>();

export async function resolveTarget(host: string): Promise<{ address: string; reach: Reach; loopback: boolean } | null> {
  const bare = canonicalHost(host);
  const cached = config.proxyCache && process.env.NODE_ENV !== "test" ? dnsCache.get(bare) : undefined;
  if (cached && Date.now() - cached.at < (cached.result ? DNS_TTL_MS : DNS_MISS_TTL_MS)) {
    perfCount("proxy.dns.hit");
    return cached.result;
  }
  const t0 = performance.now();
  const result = await resolveUncached(bare);
  perfTime("proxy.dns", performance.now() - t0);
  perfCount("proxy.dns.lookup");
  if (config.proxyCache && process.env.NODE_ENV !== "test") {
    dnsCache.set(bare, { at: Date.now(), result });
    if (dnsCache.size > 1_024) for (const k of [...dnsCache.keys()].slice(0, 256)) dnsCache.delete(k);
  }
  return result;
}

async function resolveUncached(bare: string): Promise<{ address: string; reach: Reach; loopback: boolean } | null> {
  if (bare === "localhost" || bare.endsWith(".localhost")) return { address: "127.0.0.1", reach: "self", loopback: true };
  let addrs: string[];
  if (net.isIP(bare)) addrs = [bare];
  else {
    try { addrs = (await dns.lookup(bare, { all: true })).map((r) => r.address); } catch { return null; }
  }
  if (!addrs.length) return null;
  const own = ownAddresses();
  let reach: Reach = "public", loopback = false;
  for (const a of addrs) {
    if (isLoopback(a)) loopback = true;
    const r = classifyAddress(a, own);
    if (REACH_RANK[r] > REACH_RANK[reach]) reach = r;
  }
  return { address: addrs.find((a) => net.isIPv4(a)) ?? addrs[0], reach, loopback };
}

const sadboxPorts = () => new Set([config.port, config.proxyPort, config.routesPort]);

/** Whether an allow rule can open a destination that resolves to this machine.
 *  Only a rule naming exactly this host counts — `*` and `*.suffix` do not —
 *  and loopback plus sadbox's own listeners stay closed regardless. This is
 *  for a service published on the supervisor's own host (a git server behind
 *  the host's Caddy, for example), which is otherwise unreachable from a VM. */
export function mayReachSelf(
  verdict: { decision: "allow" | "block" | "ask"; rule?: { host: string } },
  target: { address: string; loopback: boolean },
  port: number,
): boolean {
  const rule = verdict.rule;
  if (verdict.decision !== "allow" || !rule || !target.address) return false;
  if (rule.host === "*" || rule.host.startsWith("*.")) return false;
  if (target.loopback) return false;
  return !sadboxPorts().has(port);
}

let seq = 0;
const rid = () => `${(++seq).toString(36)}-${Date.now().toString(36)}`;

/** Request bodies up to this size are held back to swap placeholders in them
 *  (only for a project with items that are swapped in bodies); a larger one,
 *  or one of a binary type, goes through as it is. */
const BODY_CAP = 1 << 20;

/** Read a request body, unless it grows past `cap`: then the chunks read so
 *  far come back with `over` set, and the rest is still unread on `req`. */
export function readBody(req: IncomingMessage, cap: number): Promise<{ chunks: Buffer[]; over: boolean; aborted: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let n = 0;
    let done = false;
    const settle = (over: boolean, aborted: boolean) => {
      if (done) return;
      done = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAbort);
      req.off("close", onClose);
      req.off("error", onError);
      resolve({ chunks, over, aborted });
    };
    const onData = (c: Buffer) => {
      chunks.push(c); n += c.length;
      if (n > cap) { req.pause(); settle(true, false); }
    };
    const onEnd = () => settle(false, false);
    const onAbort = () => settle(false, true);
    const onClose = () => { if (!req.complete) settle(false, true); };
    const onError = () => settle(false, true);
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("aborted", onAbort);
    req.once("close", onClose);
    req.once("error", onError);
    if (req.destroyed || req.aborted) settle(false, true);
  });
}

/** A decoder for a response body the redactor has to read, or null if it is
 *  sent as is; undefined for an encoding it can't read (then it is not touched). */
function decoderFor(encoding: string | undefined): Transform | null | undefined {
  const e = (encoding || "identity").trim().toLowerCase();
  if (e === "identity") return null;
  if (e === "gzip" || e === "x-gzip") return zlib.createGunzip();
  if (e === "deflate") return zlib.createInflate();
  if (e === "br") return zlib.createBrotliDecompress();
  return undefined;
}

// ---- the decision both paths share ----
// Rules first, then DNS (the address that is classified is the address dialed),
// then the self/LAN guards and the approval. The caller handles the response.
/** The program asking, as it names itself in User-Agent (bounded and stripped
 *  of control characters — it is untrusted text from the VM). */
function toolFromHeaders(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers["user-agent"];
  const s = (Array.isArray(raw) ? raw[0] : raw)
    ?.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
}

type Target = { address: string; reach: Reach; loopback: boolean };
type DestCheck = { verdict: Verdict; target: Target | null; selfBlocked: boolean };

/** A private/LAN destination needs a rule naming that exact host: `*` and
 *  `*.suffix` were not written with it in mind, so they fall through to ask. */
export function narrowPrivateRule<T extends { decision: "allow" | "block" | "ask"; rule?: { host: string } }>(
  verdict: T,
  target: { reach: Reach } | null,
): T | { decision: "ask" } {
  if (!target || target.reach !== "private" || verdict.decision !== "allow" || !verdict.rule) return verdict;
  const host = verdict.rule.host;
  return host === "*" || host.startsWith("*.") ? { decision: "ask" } : verdict;
}

async function authorizeDestination(
  projectId: string | null,
  r: {
    host: string; path: string; method: string; port: number;
    scheme: "http" | "https"; protocol: "http" | "ws"; displayPath?: string; tool?: string;
  },
): Promise<DestCheck> {
  const isLink = linkTarget(r.host) !== undefined;
  let verdict = evaluate(projectId, { host: r.host, path: r.path, method: r.method, protocol: r.protocol });
  let target: Target | null = isLink ? { address: "", reach: "self", loopback: true } : null;
  let selfBlocked = false;
  if (verdict.decision !== "block") {
    if (!isLink) target = await resolveTarget(r.host);
    // This machine, and any name that resolves to it, needs an explicit rule
    // for exactly that host; loopback and sadbox's own ports are never opened.
    if (target?.reach === "self") {
      if (!mayReachSelf(verdict, target, r.port)) {
        verdict = { decision: "block" };
        selfBlocked = true;
      }
    } else {
      // a LAN address needs a rule that names it — "*" and wildcards were not written with it in mind
      const lan = target?.reach === "private";
      verdict = narrowPrivateRule(verdict, target);
      if (verdict.decision === "ask") {
        if (!projectId) verdict = { decision: "block" }; // unknown source: deny
        // the supervisor's own provisioning (clone, apt) — nobody is there to approve,
        // and a socket is not part of provisioning either
        else if (inSetup(projectId)) verdict = r.protocol === "http" && !lan ? { decision: "allow" } : { decision: "block" };
        else verdict = {
          decision: await requestApproval({
            projectId, host: r.host, method: r.method, scheme: r.scheme,
            path: r.displayPath ?? r.path, protocol: r.protocol,
            ...(r.tool ? { tool: r.tool } : {}),
          }),
        };
      }
    }
  }
  return { verdict, target, selfBlocked };
}

// ---- the request handler (shared by the http + per-host https servers) ----
function makeHandler(scheme: "http" | "https") {
  return (req: IncomingMessage, res: ServerResponse): void => {
    handleRequest(scheme, req, res).catch((e: unknown) => {
      console.error(`sadbox proxy: request failed: ${e instanceof Error ? e.message : e}`);
      try { req.resume(); } catch {}
      try {
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("sadbox: proxy request failed\n");
        }
      } catch {}
    });
  };
}

async function handleRequest(scheme: "http" | "https", req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ctx = ctxByPort.get(serverCtxKey(req.socket)) ?? { scheme, clientIp: "" };
    let host: string, path: string, port: number;
    if (scheme === "https") {
      host = canonicalHost(splitHostPort(req.headers.host || ctx.connectHost || "", 443).host);
      port = ctx.connectPort ?? 443; // the CONNECT target is authoritative for the port
      path = req.url || "/";
    } else {
      try {
        const u = new URL(req.url!);
        host = canonicalHost(u.hostname); port = u.port ? Number(u.port) : 80; path = u.pathname + u.search;
      } catch {
        ({ host, port } = splitHostPort(req.headers.host || "", 80));
        host = canonicalHost(host);
        path = req.url || "/";
      }
    }
    const method = req.method || "GET";
    const started = Date.now();
    const tool = toolFromHeaders(req.headers);
    const projectId = ctx.projectId ?? (await projectForIp(ctx.clientIp))?.id ?? null;
    const rawPath = path;
    const normalized = normalizeRequestPath(rawPath);
    // The proxy needs the canonical path for rules, bindings and the upstream;
    // its own log and approval prompts keep the shape and drop query values and
    // secret-like path segments, as WebSocket URLs already do.
    const red = redactUrl(normalized ?? rawPath);
    const record = (entry: RequestEntry) => log(projectId, {
      ...entry, path: red.path,
      ...(red.fp ? { urlFp: red.fp } : {}),
      ...(red.params.length ? { urlSecretParams: red.params } : {}),
    });
    if (normalized === null) {
      req.resume();
      try { res.writeHead(400, { "content-type": "text/plain" }); res.end("sadbox: bad request path\n"); } catch {}
      record({ id: rid(), ts: started, method, scheme, host, path: rawPath, status: 400, decision: "blocked", reqBytes: 0, respBytes: 0, durationMs: Date.now() - started, error: "bad request path" });
      return;
    }
    path = normalized;

    // network cut off: nothing leaves, whatever the rules say — checked per request,
    // so a tunnel opened before the switch was flipped stops carrying anything too.
    // This comes before the vault and Claude endpoints too: cut off means nothing.
    if (isCutOff(projectId)) {
      req.resume();
      try { res.writeHead(403, { "content-type": "text/plain" }); res.end(`sadbox: ${CUTOFF_MESSAGE}\n`); } catch {}
      record({ id: rid(), ts: started, method, scheme, host, path, status: 403, decision: "blocked", reqBytes: 0, respBytes: 0, durationMs: Date.now() - started, error: CUTOFF_MESSAGE });
      return;
    }

    // the vault, as a VM sees it: answered here, never forwarded anywhere
    if (host === VAULT_HOST) {
      req.resume();
      return serveVault(projectId, scheme, method, path, res, tool);
    }

    // Claude's token endpoint: answered by sadbox, which owns the login (A7) —
    // a VM never gets, or spends, a real token
    if (projectId && isClaudeTokenRequest(scheme, host, method, path)) {
      const { chunks, aborted } = await readBody(req, BODY_CAP);
      if (aborted) return;
      const name = db.query<{ name: string }, [string]>("SELECT name FROM projects WHERE id = ?").get(projectId)?.name ?? projectId;
      const r = await answerTokenRequest(projectId, name, host, Buffer.concat(chunks).toString("utf8"), String(req.headers["content-type"] || ""), res);
      record({
        id: rid(), ts: started, method, scheme, host, path, status: r.status, decision: "allowed",
        reqBytes: 0, respBytes: 0, durationMs: Date.now() - started, credentials: [CLAUDE_LOGIN_NAME],
        ...(r.status >= 400 ? { error: r.note } : {}),
      });
      return;
    }

    // link names are handled before a request gets here (see acceptClient); one
    // arriving any other way — a Host header inside some other tunnel — is refused
    const { verdict, target, selfBlocked } = await authorizeDestination(projectId, {
      host, path, method, port, scheme, protocol: "http", displayPath: red.path, ...(tool ? { tool } : {}),
    });
    if (verdict.decision === "allow" && !target) {
      req.resume();
      try { res.writeHead(502, { "content-type": "text/plain" }); res.end(`sadbox: cannot resolve ${host}\n`); } catch {}
      record({ id: rid(), ts: started, method, scheme, host, path, status: 502, decision: "allowed", reqBytes: 0, respBytes: 0, durationMs: Date.now() - started, error: "cannot resolve host" });
      return;
    }

    if (verdict.decision === "block") {
      req.resume(); // drain body
      const why = selfBlocked
        ? `sadbox: blocked ${host} — it resolves to this machine, so add an allow rule for exactly this host under Settings (* and wildcards do not count; loopback and sadbox's own ports stay closed)\n`
        : `sadbox: blocked ${host}\n`;
      try { res.writeHead(403, { "content-type": "text/plain" }); res.end(why); } catch {}
      record({ id: rid(), ts: started, method, scheme, host, path, status: 403, decision: "blocked", reqBytes: 0, respBytes: 0, durationMs: Date.now() - started });
      return;
    }

    // allowed -> forward upstream
    const headers: Record<string, unknown> = { ...req.headers };
    delete headers["proxy-connection"];

    // A textual body is held back to swap placeholders in it — only for a
    // project with items swapped in bodies, and only up to BODY_CAP.
    const contentType = String(req.headers["content-type"] || "");
    let held: { chunks: Buffer[]; over: boolean; aborted: boolean } | null = null;
    if (projectId && scheme === "https" && textualType(contentType) && swapsBodies(projectId)
        && Number(req.headers["content-length"] || 0) <= BODY_CAP) {
      held = await readBody(req, BODY_CAP);
      if (held.aborted) return;
    }
    const swapBodyIn: SwapBody | null = held && !held.over
      ? { text: Buffer.concat(held.chunks).toString("utf8"), contentType } : null;

    // proxy vault items: placeholder -> real value, before the header rules
    // run (so an explicit `set` rule still has the last word)
    let creds: SwapResult | null = null;
    if (projectId) {
      const swapReq = { scheme, host, path, method };
      creds = substituteRequest(projectId, swapReq, headers, new Set(), swapBodyIn);
      // a real value never travels unencrypted; fail loudly rather than send a placeholder that 401s
      let why = creds.plainHttp.length ? `${creds.plainHttp.join(", ")} is only sent over https` : null;
      const approved = new Set<string>();
      for (const u of why ? [] : creds.unbound) {
        // the provisioning window has nobody to ask, so an unbound secret is simply refused
        const d = inSetup(projectId) ? "block"
          : await requestApproval({ projectId, host, method, scheme, path: red.path, credential: u, ...(tool ? { tool } : {}) });
        if (d === "block") { why = `${u.name} is not allowed to ${host}`; break; }
        approved.add(u.secretId);
      }
      if (why) {
        req.resume();
        try { res.writeHead(403, { "content-type": "text/plain" }); res.end(`sadbox: ${why}\n`); } catch {}
        record({
          id: rid(), ts: started, method, scheme, host, path, status: 403, decision: "blocked",
          reqBytes: 0, respBytes: 0, durationMs: Date.now() - started, error: why,
          ...(creds.inUrl.length ? { credentialInUrl: creds.inUrl } : {}),
        });
        return;
      }
      if (approved.size) {
        const more = substituteRequest(projectId, { ...swapReq, path: creds.path }, headers, approved,
          swapBodyIn && { text: creds.body!, contentType });
        creds = { ...creds, injected: [...creds.injected, ...more.injected], path: more.path, body: more.body };
      }
      if (scheme !== "https" && secretHeaderRuleNeedsHttps(projectId, host)) {
        req.resume();
        const why = "a secret-backed header rule is only sent over https";
        try { res.writeHead(403, { "content-type": "text/plain" }); res.end(`sadbox: ${why}\n`); } catch {}
        record({ id: rid(), ts: started, method, scheme, host, path, status: 403, decision: "blocked", reqBytes: 0, respBytes: 0, durationMs: Date.now() - started, error: why });
        return;
      }
      applyHeaders(projectId, host, "request", headers, scheme);
    }
    const credLog = (redacted: string[] = []) => ({
      ...(creds?.injected.length ? { credentials: creds.injected } : {}),
      ...(redacted.length ? { redacted } : {}),
      ...(creds?.inUrl.length ? { credentialInUrl: creds.inUrl } : {}),
    });

    let reqBytes = 0, respBytes = 0;
    req.on("data", (c: Buffer) => { reqBytes += c.length; });
    // a body swapped here goes on as one piece, with its new length
    const sendBody = swapBodyIn ? Buffer.from(creds?.body ?? swapBodyIn.text, "utf8") : null;
    if (sendBody) {
      reqBytes = sendBody.length;
      delete headers["transfer-encoding"];
      delete headers["expect"]; // answered here already
      headers["content-length"] = String(sendBody.length);
    }

    const mod = scheme === "https" ? https : http;
    const agent = scheme === "https" ? httpsAgent : httpAgent;
    const send = (allowRetry: boolean) => {
      const up = mod.request(
        // connect to the address that was classified; Host header + SNI keep the name
        { host: target!.address, port, method, path: creds?.path ?? path, headers: headers as any, agent,
          ...(net.isIP(host) ? {} : { servername: host }) },
        (upRes) => {
          const out: Record<string, unknown> = { ...upRes.headers };
          // response header rules first, then scrub: a rule cannot smuggle a
          // real secret back to the VM after redaction
          if (projectId) applyHeaders(projectId, host, "response", out, scheme);
          const redacted = projectId ? redactResponse(projectId, out) : [];
          // …or in a textual body (decoded first if compressed; sent on uncompressed)
          const status = upRes.statusCode || 502;
          const hasBody = method !== "HEAD" && status !== 204 && status !== 304;
          const decoder = decoderFor(upRes.headers["content-encoding"] as string | undefined);
          const redactor = projectId && hasBody && decoder !== undefined && textualType(String(upRes.headers["content-type"] || ""))
            ? bodyRedactor(projectId) : null;
          if (redactor) {
            delete out["content-length"];
            if (decoder) delete out["content-encoding"];
          }
          try { res.writeHead(status, out as any); } catch {}
          upRes.on("data", (c: Buffer) => { respBytes += c.length; });
          const done = () => record({
            id: rid(), ts: started, method, scheme, host, path, status: upRes.statusCode ?? null,
            decision: "allowed", ruleId: verdict.rule?.id ?? null, reqBytes, respBytes, durationMs: Date.now() - started,
            ...credLog([...new Set([...redacted, ...(redactor?.redacted ?? [])])]),
          });
          if (!redactor) {
            upRes.pipe(res);
            upRes.on("end", done);
            return;
          }
          const scrub = new Transform({
            transform(chunk: Buffer, _enc, cb) { cb(null, redactor.write(chunk)); },
            flush(cb) { cb(null, redactor.end()); },
          });
          const fail = () => { try { res.destroy(); } catch {} };
          (decoder ? upRes.pipe(decoder).on("error", fail) : upRes).pipe(scrub).pipe(res);
          scrub.on("end", done);
        },
      );
      up.on("error", (e: Error) => {
        // A keep-alive socket the upstream closed between requests is retried
        // once, as long as no body bytes went out (Q-10).
        if (allowRetry && reqBytes === 0 && !sendBody && !held && !res.headersSent
            && /ECONNRESET|EPIPE|ECONNABORTED|socket hang up/i.test(e.message)) {
          send(false);
          return;
        }
        try { res.writeHead(502, { "content-type": "text/plain" }); res.end(`sadbox: upstream error: ${e.message}\n`); } catch {}
        record({
          id: rid(), ts: started, method, scheme, host, path, status: 502, decision: "allowed",
          ruleId: verdict.rule?.id ?? null, reqBytes, respBytes, durationMs: Date.now() - started, error: e.message,
          ...credLog(),
        });
      });
      if (sendBody) up.end(sendBody);
      else if (held) {
        // held back but too large to swap: what was read, then the rest as it comes
        for (const c of held.chunks) { up.write(c); reqBytes += c.length; }
        req.pipe(up);
        req.resume();
      } else req.pipe(up);
    };
    send(true);
}


// ---- outbound WebSockets (docs/WEBSOCKET-EGRESS-PLAN.md) ----
// The handshake is an ordinary request with Upgrade: websocket, so it is
// classified by the same authorizeDestination() as HTTP. Only after a verdict,
// a strict handshake check and a 101 that proves the upstream is a WebSocket
// endpoint is anything spliced. Every open socket is re-checked once a second
// against its rule and the project grant (continuous authorization).
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function rawHeaderValues(msg: { rawHeaders: string[] }, name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < msg.rawHeaders.length; i += 2) {
    if (msg.rawHeaders[i].toLowerCase() === name) out.push(msg.rawHeaders[i + 1]);
  }
  return out;
}

function headerTokens(msg: { rawHeaders: string[] }, name: string): string[] {
  return rawHeaderValues(msg, name).join(",").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
}

function reasonPhrase(status: number): string {
  return status === 426 ? "Upgrade Required"
    : status === 403 ? "Forbidden"
    : status === 429 ? "Too Many Requests"
    : status === 502 ? "Bad Gateway"
    : "Bad Request";
}

/** A raw HTTP response for a socket that has not been upgraded yet. */
function rawReply(socket: net.Socket, status: number, message: string, extra = ""): void {
  if (socket.destroyed) return;
  const body = `sadbox: ${message}\n`;
  const head = `HTTP/1.1 ${status} ${reasonPhrase(status)}\r\ncontent-type: text/plain\r\n` +
    `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n${extra}\r\n`;
  try { socket.end(head + body); } catch { socket.destroy(); }
}

type Handshake = { ok: true; headers: Record<string, unknown>; key: string } | { ok: false; status: number; reason: string };

/** What a WebSocket handshake must look like. Strict on purpose: "any other
 *  upgrade" is a generic tunnel, and duplicate/ambiguous headers are smuggling. */
export function checkHandshake(
  req: IncomingMessage, path: string, connectHost: string | undefined, connectPort: number | undefined,
): Handshake {
  if (req.method !== "GET") return { ok: false, status: 400, reason: "a WebSocket handshake must be a GET" };
  if (req.httpVersion !== "1.1") return { ok: false, status: 400, reason: "a WebSocket handshake must be HTTP/1.1" };
  if (!path.startsWith("/")) return { ok: false, status: 400, reason: "a WebSocket handshake needs an origin-form path" };

  const hosts = rawHeaderValues(req, "host");
  if (hosts.length !== 1) return { ok: false, status: 400, reason: "exactly one Host header is required" };
  const hp = splitHostPort(hosts[0].trim(), 443);
  const wantHost = (connectHost ?? "").toLowerCase().replace(/\.$/, "");
  if (hp.host.toLowerCase().replace(/\.$/, "") !== wantHost) {
    return { ok: false, status: 400, reason: "the Host header does not match the CONNECT target" };
  }
  if (connectPort && hp.port !== connectPort) {
    return { ok: false, status: 400, reason: "the Host port does not match the CONNECT target" };
  }

  const upgrades = rawHeaderValues(req, "upgrade");
  if (upgrades.length !== 1 || upgrades[0].trim().toLowerCase() !== "websocket") {
    return { ok: false, status: 400, reason: "only Upgrade: websocket is supported" };
  }
  const conns = rawHeaderValues(req, "connection");
  if (conns.length !== 1) return { ok: false, status: 400, reason: "exactly one Connection header is required" };
  const conn = headerTokens(req, "connection");
  if (!conn.includes("upgrade") || conn.includes("close")) {
    return { ok: false, status: 400, reason: "Connection must contain upgrade and not close" };
  }

  const versions = rawHeaderValues(req, "sec-websocket-version");
  if (versions.length !== 1 || versions[0].trim() !== "13") {
    return { ok: false, status: 426, reason: "a WebSocket handshake needs Sec-WebSocket-Version: 13" };
  }
  const keys = rawHeaderValues(req, "sec-websocket-key");
  const key = keys.length === 1 ? keys[0].trim() : "";
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key, "base64").length !== 16) {
    return { ok: false, status: 400, reason: "a valid Sec-WebSocket-Key is required" };
  }

  const lengths = rawHeaderValues(req, "content-length");
  if (lengths.length > 1) return { ok: false, status: 400, reason: "duplicate Content-Length" };
  if (lengths.length === 1 && lengths[0].trim() !== "0") {
    return { ok: false, status: 400, reason: "a WebSocket handshake has no body" };
  }
  if (req.headers["transfer-encoding"] || req.headers["expect"]) {
    return { ok: false, status: 400, reason: "a WebSocket handshake has no body" };
  }

  const headers: Record<string, unknown> = { ...req.headers };
  for (const k of ["proxy-connection", "keep-alive", "te", "trailer", "transfer-encoding", "expect", "content-length"]) {
    delete headers[k];
  }
  headers.connection = "Upgrade";
  headers.upgrade = "websocket";
  return { ok: true, headers, key };
}

function logWs(
  projectId: string, started: number, scheme: "http" | "https", host: string, red: RedactedUrl,
  status: number, decision: "allowed" | "blocked", error?: string, extra: Partial<RequestEntry> = {},
): void {
  recordRequest(projectId, {
    id: rid(), ts: started, method: "GET", scheme, host, path: red.path, status, decision,
    reqBytes: 0, respBytes: 0, durationMs: Date.now() - started, protocol: "ws",
    ...(red.fp ? { urlFp: red.fp } : {}),
    ...(red.params.length ? { urlSecretParams: red.params } : {}),
    ...(error ? { error } : {}),
    ...extra,
  });
}

let wsSweeper: ReturnType<typeof setInterval> | null = null;

function startWsSweeper(): void {
  if (wsSweeper) return;
  wsSweeper = setInterval(() => {
    const now = Date.now();
    // the capability can be switched off in Settings while sockets are open
    if (!wsEgressEnabled()) {
      for (const h of allSockets()) h.close("disabled");
      return;
    }
    for (const h of allSockets()) {
      if (!wsGrantActive(h.projectId, now)) { h.close("grant-expired"); continue; }
      const v = evaluate(h.projectId, { host: h.host, path: h.path, method: "GET", protocol: "ws" });
      if (v.decision !== "allow" || v.rule?.id !== h.ruleId) {
        h.close(v.decision === "block" ? "rule-gone" : "rule-changed");
      }
    }
  }, 1_000);
  wsSweeper.unref?.();
}

function makeUpgradeHandler(scheme: "http" | "https") {
  return (req: IncomingMessage, socket: net.Socket, clientHead: Buffer): void => {
    handleUpgrade(scheme, req, socket, clientHead).catch((e: unknown) => {
      console.error(`sadbox proxy: upgrade failed: ${e instanceof Error ? e.message : e}`);
      rawReply(socket, 502, "proxy request failed");
    });
  };
}

async function handleUpgrade(scheme: "http" | "https", req: IncomingMessage, socket: net.Socket, clientHead: Buffer): Promise<void> {
    socket.on("error", () => {});
    const started = Date.now();
    const ctx = ctxByPort.get(serverCtxKey(req.socket)) ?? { scheme, clientIp: "" };
    const projectId = ctx.projectId ?? (await projectForIp(ctx.clientIp))?.id ?? null;

    let host = "", path = "";
    if (scheme === "https") {
      host = canonicalHost(splitHostPort(req.headers.host || ctx.connectHost || "", 443).host);
      path = req.url || "/";
    } else {
      try {
        const u = new URL(req.url!);
        host = canonicalHost(u.hostname); path = u.pathname + u.search;
      } catch {
        ({ host } = splitHostPort(req.headers.host || "", 80));
        host = canonicalHost(host);
        path = req.url || "/";
      }
    }
    const rawPath = path;
    const normalized = normalizeRequestPath(rawPath);
    const red = redactUrl(normalized ?? rawPath);
    const tool = toolFromHeaders(req.headers);
    const refuse = (status: number, reason: string, extra = ""): void => {
      if (projectId) logWs(projectId, started, scheme, host, red, status, "blocked", reason);
      rawReply(socket, status, reason, extra);
    };
    if (normalized === null) return refuse(400, "bad request path");
    path = normalized;

    if (!projectId) return refuse(403, "no project owns this connection");
    if (isCutOff(projectId)) return refuse(403, CUTOFF_MESSAGE);
    if (scheme !== "https") return refuse(403, "outbound WebSockets need wss (TLS)");
    if (!wsEgressEnabled()) return refuse(403, "outbound WebSockets are not enabled on this host (Settings → Features)");
    if (inSetup(projectId)) return refuse(403, "this project is still being provisioned");
    if (!wsGrantActive(projectId)) return refuse(403, "outbound WebSockets are off for this project");
    if (config.wsUrlCredentials === "block" && red.params.length) {
      return refuse(403, "credential-in-url: this URL carries a credential; use a header");
    }
    if (countSockets(projectId) >= config.wsMaxSockets) {
      return refuse(429, "too many outbound WebSocket connections for this project");
    }

    const check = checkHandshake(req, path, ctx.connectHost, ctx.connectPort ?? 443);
    if (!check.ok) return refuse(check.status, check.reason, check.status === 426 ? "sec-websocket-version: 13\r\n" : "");

    // A socket's response cannot be scrubbed, so a proxy-injected secret never
    // travels on the handshake. A literal the app already holds is its choice.
    const creds = substituteRequest(projectId, { scheme, host, path, method: "GET" }, check.headers, new Set());
    if (creds.injected.length || creds.unbound.length || creds.inUrl.length) {
      return refuse(403, "secrets-need-fetch: a WebSocket handshake cannot carry a proxy secret; fetch it into the VM instead");
    }
    if (headerRuleInjectsSecret(projectId, host)) {
      return refuse(403, "secrets-need-fetch: a WebSocket handshake cannot carry a proxy secret; fetch it into the VM instead");
    }
    applyHeaders(projectId, host, "request", check.headers, scheme);

    let { verdict, target, selfBlocked } = await authorizeDestination(projectId, {
      host, path, method: "GET", port: ctx.connectPort ?? 443, scheme,
      protocol: "ws", displayPath: red.path, ...(tool ? { tool } : {}),
    });
    // an approval that just created the rule leaves the verdict without it; fetch it
    if (verdict.decision === "allow" && !verdict.rule) {
      const again = evaluate(projectId, { host, path, method: "GET", protocol: "ws" });
      if (again.decision === "allow" && again.rule) verdict = again;
    }
    if (verdict.decision === "block") {
      return refuse(403, selfBlocked
        ? "this host resolves to sadbox; it needs a rule naming the exact host"
        : "blocked by a rule or a denied approval");
    }
    if (!verdict.rule || !target) return refuse(403, "a WebSocket needs a wss rule for this host");

    const port = ctx.connectPort ?? 443;
    // an optional private CA is added to the system roots; verification stays on
    let extraCa: string[] | undefined;
    if (config.wsUpstreamCa) {
      try { extraCa = [...rootCertificates, readFileSync(config.wsUpstreamCa, "utf8")]; }
      catch { return refuse(502, "the configured upstream CA could not be read"); }
    }
    const up = https.request({
      host: target.address, port, method: "GET", path, headers: check.headers as any,
      agent: false, timeout: 10_000,
      ...(extraCa ? { ca: extraCa } : {}),
      ...(net.isIP(host) ? {} : { servername: host }),
    });
    let settled = false;
    up.on("timeout", () => up.destroy(new Error("the handshake timed out")));
    up.on("error", (e: Error) => {
      if (settled || socket.destroyed) return;
      settled = true;
      logWs(projectId, started, scheme, host, red, 502, "allowed", e.message);
      rawReply(socket, 502, `upstream error: ${e.message}`);
    });
    up.on("response", (upRes) => {
      if (settled) { upRes.resume(); return; }
      settled = true;
      // Not an upgrade: forward the ordinary HTTP response and close.
      const status = upRes.statusCode ?? 502;
      if (socket.destroyed) { upRes.resume(); return; }
      let head = `HTTP/1.1 ${status} ${upRes.statusMessage || ""}\r\n`;
      for (let i = 0; i + 1 < upRes.rawHeaders.length; i += 2) head += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      head += "\r\n";
      try { socket.write(head); } catch {}
      let n = 0;
      upRes.on("data", (c: Buffer) => { n += c.length; });
      upRes.pipe(socket);
      upRes.on("end", () => {
        logWs(projectId, started, scheme, host, red, status, "allowed", undefined, { respBytes: n });
        try { socket.end(); } catch {}
      });
    });
    up.on("upgrade", (upRes, upSocket, upHead) => {
      if (settled) { try { upSocket.destroy(); } catch {} return; }
      settled = true;
      const status = upRes.statusCode;
      const upgrades = rawHeaderValues(upRes, "upgrade");
      const conn = headerTokens(upRes, "connection");
      const accept = (rawHeaderValues(upRes, "sec-websocket-accept")[0] ?? "").trim();
      const expected = createHash("sha1").update(check.key + WS_GUID).digest("base64");
      const bad = status !== 101
        || upgrades.length !== 1 || upgrades[0].trim().toLowerCase() !== "websocket"
        || !conn.includes("upgrade")
        || accept !== expected
        || upRes.headers["content-length"] !== undefined
        || upRes.headers["transfer-encoding"] !== undefined;
      if (bad) {
        try { upSocket.destroy(); } catch {}
        logWs(projectId, started, scheme, host, red, 502, "blocked", "bad-accept");
        rawReply(socket, 502, "the upstream did not complete a WebSocket handshake");
        return;
      }

      // response header rules and redaction apply to the 101 too; scrub last
      const out: Record<string, unknown> = { ...upRes.headers };
      if (projectId) {
        applyHeaders(projectId, host, "response", out, scheme);
        redactResponse(projectId, out);
      }
      let head101 = "HTTP/1.1 101 Switching Protocols\r\n";
      for (const [k, v] of Object.entries(out)) {
        if (v === undefined) continue;
        for (const one of Array.isArray(v) ? v : [v]) head101 += `${k}: ${one}\r\n`;
      }
      head101 += "\r\n";
      try { socket.write(head101); } catch {}
      if (upHead.length) try { socket.write(upHead); } catch {}
      if (clientHead.length) try { upSocket.write(clientHead); } catch {}

      let bytesIn = clientHead.length, bytesOut = upHead.length;
      let closed = false;
      const id = rid();
      const handle = {
        id, projectId, ruleId: verdict.rule!.id, host, path, openedAt: started,
        bytesIn: 0, bytesOut: 0, close: (reason: string) => close(reason),
      };
      const untrack = registerSocket(handle);
      const close = (reason: string): void => {
        if (closed) return;
        closed = true;
        clearInterval(rateTimer);
        try { socket.destroy(); } catch {}
        try { upSocket.destroy(); } catch {}
        untrack();
        finishRequest(projectId, id, {
          reqBytes: bytesIn, respBytes: bytesOut, durationMs: Date.now() - started,
          ...(reason !== "peer" ? { error: reason } : {}),
        });
        perfCount(`ws.close.${reason}`);
      };

      let lastAt = Date.now(), lastIn = 0, lastOut = 0;
      const rateTimer = setInterval(() => {
        const now = Date.now();
        const kbps = (((bytesIn - lastIn) + (bytesOut - lastOut)) / 1_024) / Math.max(0.2, (now - lastAt) / 1_000);
        lastAt = now; lastIn = bytesIn; lastOut = bytesOut;
        if (kbps > config.wsRateKbps) close("rate");
        else if (bytesIn + bytesOut > config.wsMaxMb * 1_048_576) close("volume");
      }, 1_000);
      rateTimer.unref?.();

      const c2u = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytesIn += chunk.length; handle.bytesIn = bytesIn; cb(null, chunk);
        },
      });
      const u2c = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytesOut += chunk.length; handle.bytesOut = bytesOut; cb(null, chunk);
        },
      });
      socket.pipe(c2u).pipe(upSocket);
      upSocket.pipe(u2c).pipe(socket);
      socket.setTimeout(config.wsIdleMs, () => close("idle"));
      upSocket.setTimeout(config.wsIdleMs, () => close("idle"));
      socket.on("close", () => close("peer"));
      upSocket.on("close", () => close("peer"));
      socket.on("error", () => close("peer"));
      upSocket.on("error", () => close("peer"));

      logWs(projectId, started, scheme, host, red, 101, "allowed", undefined, {
        ruleId: verdict.rule!.id, id,
      });
      perfCount("ws.open");
    });
    up.end();
}

const hostOfUrl = (u?: string) => { try { return canonicalHost(new URL(u || "").hostname); } catch { return ""; } };
const pathOfUrl = (u?: string) => { try { const x = new URL(u || ""); return x.pathname + x.search; } catch { return ""; } };

function log(projectId: string | null, entry: RequestEntry): void {
  if (projectId) recordRequest(projectId, entry);
}

// ---- servers ----
let httpServer: http.Server | null = null;
let httpPort = 0;
let proxyServer: net.Server | null = null;
const hostServers = new Map<string, Promise<number>>();
const hostServerInstances = new Map<string, https.Server>();
const MAX_HOST_SERVERS = 256;

/** The loopback TLS server for one hostname, created on demand. The certificate
 *  may be fresh but not yet valid on a lagging guest clock; wait for it, capped,
 *  instead of delaying every other request (Q-10). */
function serverForHost(rawHost: string): Promise<number> {
  const host = canonicalHost(rawHost);
  let pr = hostServers.get(host);
  if (pr) return pr;
  pr = (async () => {
    const minted = await certificateForHost(host);
    const wait = minted.readyAt - Date.now();
    if (wait > 0) await Bun.sleep(Math.min(wait, 10_000));
    return await new Promise<number>((resolve, reject) => {
      const s = https.createServer({ key: leafKey(), cert: minted.cert }, makeHandler("https"));
      s.on("upgrade", makeUpgradeHandler("https"));
      s.on("error", reject);
      s.listen(0, "127.0.0.1", () => {
        hostServerInstances.set(host, s);
        evictHostServers();
        resolve((s.address() as net.AddressInfo).port);
      });
    });
  })().catch((e) => { hostServers.delete(host); hostServerInstances.delete(host); throw e; });
  hostServers.set(host, pr);
  return pr;
}

/** A VM that visits many hosts must not leave a listener per host forever. The
 *  cert/listener is made again on demand; existing connections are untouched. */
function evictHostServers(): void {
  while (hostServers.size > MAX_HOST_SERVERS) {
    const oldest = hostServers.keys().next().value as string | undefined;
    if (!oldest) return;
    hostServers.delete(oldest);
    const s = hostServerInstances.get(oldest);
    hostServerInstances.delete(oldest);
    try { s?.close(); } catch {}
  }
}

/** Loopback connections are keyed by the client socket's address:port, so a
 *  port reused by a new connection cannot inherit the old one's project. The
 *  loopback client and the server that accepts it see the same pair from
 *  opposite sides. */
const clientCtxKey = (s: net.Socket) => `${bareAddress(s.localAddress || "")}:${s.localPort ?? 0}`;
const serverCtxKey = (s: net.Socket) => `${bareAddress(s.remoteAddress || "")}:${s.remotePort ?? 0}`;

function toLoopback(stream: net.Socket, port: number, ctx: Ctx, prefix?: Buffer): void {
  const lb = net.connect(port, "127.0.0.1", () => {
    ctxByPort.set(clientCtxKey(lb), ctx);
    if (prefix && prefix.length) lb.write(prefix);
    stream.pipe(lb);
    lb.pipe(stream);
  });
  lb.on("close", () => { ctxByPort.delete(clientCtxKey(lb)); });
  lb.on("error", () => { try { stream.destroy(); } catch {} });
  stream.on("error", () => { try { lb.destroy(); } catch {} });
}

// ---- per-project sockets: the proxy channel into a network-less VM ----
// Each VM publishes one unix socket to the host (see net/guest.ts). The proxy
// keeps a few idle connections dialed into it; the VM's relay hands each of its
// programs one of them, and the first bytes to arrive are that program's proxy
// request. Whatever arrives on a project's socket is that project — no guessing
// from addresses — and since the host does the dialing, a supervisor restart
// just means the pool is re-dialed.
const CARRIERS = config.guestRelayIdle;
type Pool = { path: string; idle: Set<net.Socket>; dialing: number; failures: number; timer: ReturnType<typeof setTimeout> | null; stopped: boolean };
const pools = new Map<string, Pool>();

export function projectSocketPath(projectId: string): string {
  const p = join(runDir(), `${projectId}.sock`);
  // sun_path is 104 bytes on macOS; a longer path cannot be created or dialed
  if (Buffer.byteLength(p) > 100) throw new Error(`data dir path is too long for a unix socket (${p}) — set SADBOX_DATA to a shorter path`);
  return p;
}

function fill(projectId: string): void {
  const pool = pools.get(projectId);
  if (!pool || pool.stopped) return;
  // while the VM is not answering, probe with a single dial instead of a full set
  const want = pool.failures > 0 ? 1 : CARRIERS;
  while (pool.idle.size + pool.dialing < want) dial(projectId, pool);
}

function dial(projectId: string, pool: Pool): void {
  pool.dialing++;
  let connected = false, used = false;
  const s = net.connect(pool.path);
  s.on("error", () => {});
  s.once("connect", () => {
    connected = true; pool.dialing--; pool.idle.add(s);
    // still open a moment later: the relay is really there — dial the rest
    setTimeout(() => { if (!s.destroyed && pool.failures > 0) { pool.failures = 0; fill(projectId); } }, 1000);
    acceptClient(s, projectId, () => {   // a program in the VM took this carrier
      used = true; pool.failures = 0; pool.idle.delete(s);
      fill(projectId);
    });
  });
  s.on("close", () => {
    if (!connected) pool.dialing--;
    pool.idle.delete(s);
    if (used || pool.stopped) return;
    // An idle carrier should stay open. One that closes (or never connects)
    // means nothing is listening in the VM: stopped, still booting, or the
    // relay is gone. Retry on a backoff rather than spinning.
    pool.failures++;
    if (pool.timer) return;
    pool.timer = setTimeout(() => {
      pool.timer = null;
      if (pool.failures % 4 === 0) void reviveRelay(projectId);
      fill(projectId);
    }, Math.min(5000, 250 * 2 ** Math.min(pool.failures, 5)));
  });
}

/** The VM is up but its relay is not answering (VM was restarted, or the relay
 *  was killed): start it again. */
async function reviveRelay(projectId: string): Promise<void> {
  const p = db.query<{ name: string }, [string]>(
    "SELECT name FROM projects WHERE id=? AND state='running'").get(projectId);
  if (!p) return;
  const info = await driver.inspect(refFor(p.name)).catch(() => null);
  if (info?.state === "running" && info.isolated) await startGuestRelay(refFor(p.name)).catch(() => {});
}

/** Start keeping carriers dialed into a project's socket (idempotent). Returns
 *  the host path the VM's socket must be published at. */
export function openProjectSocket(projectId: string): string {
  const path = projectSocketPath(projectId);
  if (!pools.has(projectId)) {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    chmodSync(runDir(), 0o700); // whoever can dial these sockets can read a VM's traffic
    pools.set(projectId, { path, idle: new Set(), dialing: 0, failures: 0, timer: null, stopped: false });
  }
  fill(projectId);
  return path;
}

/** Drop the current carriers and dial fresh ones — after a VM is (re)created
 *  the old ones point at a VM that no longer exists. */
export function redialProjectSocket(projectId: string): void {
  const pool = pools.get(projectId);
  if (!pool) return;
  for (const s of [...pool.idle]) s.destroy();
  pool.failures = 0;
  if (pool.timer) { clearTimeout(pool.timer); pool.timer = null; }
  fill(projectId);
}

export function closeProjectSocket(projectId: string): void {
  const pool = pools.get(projectId);
  if (pool) {
    pool.stopped = true;
    if (pool.timer) clearTimeout(pool.timer);
    for (const s of pool.idle) s.destroy();
    pools.delete(projectId);
  }
  try { rmSync(join(runDir(), `${projectId}.sock`), { force: true }); } catch {}
}

// ---- guest wiring: trust the CA + point tools at the proxy ----
/** The VM's proxy environment (also the named-route export Vite reads). */
/** The VM's identity as a shell variable pair: an agent started in the workdir
 *  has no other way to know what the project is called (the hostname is
 *  `sadbox-<name>`, the cwd is generic), so it invents one — "millrace" instead
 *  of the project's own name. */
export interface GuestProject {
  id: string;
  name: string;
}

export function netEnvContent(info: { isolated?: boolean; gateway?: string }, project?: GuestProject): string {
  // A network-less VM reaches the proxy through the relay on its own loopback;
  // a legacy VM on a real network dials the host's address on that network.
  let url: string, noProxy = "localhost,127.0.0.1,::1";
  if (info.isolated) {
    url = `http://127.0.0.1:${config.guestProxyPort}`;
  } else {
    if (!info.gateway) throw new Error("VM has no network gateway (is it running?)");
    url = `http://${info.gateway}:${config.proxyPort}`;
    noProxy += `,${info.gateway}`;
  }
  const routeHosts = viteAllowedHostsEnv(); // Vite in the VM answers on named-route hosts
  return [
    `export HTTP_PROXY="${url}"`, `export HTTPS_PROXY="${url}"`, `export ALL_PROXY="${url}"`,
    `export http_proxy="${url}"`, `export https_proxy="${url}"`, `export all_proxy="${url}"`,
    `export NO_PROXY="${noProxy}"`, `export no_proxy="${noProxy}"`,
    `export NODE_EXTRA_CA_CERTS="${config.guestCaPath}"`,
    `export NODE_USE_ENV_PROXY=1`, // Node's built-in fetch ignores the proxy vars without it
    `export PI_PROXY="${url}"`, // oh-my-pi sends Anthropic calls over node:https and only hands off to a proxy for PI_PROXY
    `export REQUESTS_CA_BUNDLE="${config.guestCaBundle}"`,
    `export SSL_CERT_FILE="${config.guestCaBundle}"`,
    `export GIT_SSL_CAINFO="${config.guestCaBundle}"`,
    ...(project ? [
      `export SADBOX_PROJECT=${JSON.stringify(project.name)}`,   // what an agent should call the work
      `export SADBOX_PROJECT_ID=${JSON.stringify(project.id)}`,
    ] : []),
    ...(routeHosts ? [routeHosts] : []),
    "",
  ].join("\n");
}

/** Trust the CA, install the guest tools (and relay), and write net.env — one
 *  guest round trip instead of four (S-03). None of it is secret: the CA is
 *  public and net.env holds proxy URLs only. */
export async function installGuestProxy(ref: string, project?: GuestProject): Promise<void> {
  if (!caReady()) throw new Error("proxy CA not initialized (is openssl installed?)");
  const ca = caCertPem();
  const info = await driver.inspect(ref);
  const env = netEnvContent(info, project);
  const caBlock = ca.endsWith("\n") ? ca : `${ca}\n`;
  const envBlock = env.endsWith("\n") ? env : `${env}\n`;
  const script = [
    `umask 022 && mkdir -p $(dirname ${config.guestCaPath}) && cat > ${config.guestCaPath} <<'SADBOX_CA_EOF'\n${caBlock}SADBOX_CA_EOF\nupdate-ca-certificates >/dev/null 2>&1 || exit 6`,
    guestToolsScript(),
    // a subshell: the relay script ends with `exit 0` on success, which must
    // not skip the net.env write after it
    ...(info.isolated ? [`( ${relayStartScript()} ) || exit 7`] : []),
    `mkdir -p $(dirname ${config.guestNetEnvFile}) && cat > ${config.guestNetEnvFile} <<'SADBOX_ENV_EOF'\n${envBlock}SADBOX_ENV_EOF\nchown ${config.guestUser}:${config.guestUser} $(dirname ${config.guestNetEnvFile}) ${config.guestNetEnvFile} 2>/dev/null; true`,
  ].join("; ");
  let install;
  for (let attempt = 1; ; attempt++) {
    install = await driver.exec(ref, ["bash", "-c", script], { user: "root", timeoutMs: 30_000 });
    if (install.exitCode === 0 || (install.exitCode !== 124 && install.exitCode !== 255) || attempt >= 3) break;
    console.error(`⚠ ${ref}: the VM did not answer (exit ${install.exitCode}) — retrying (${attempt + 1}/3)`);
    await Bun.sleep(1000 * attempt);
  }
  if (install.exitCode !== 0) throw new Error(`could not connect the VM to the proxy: ${install.stderr.trim() || `exit ${install.exitCode}`}`);
  noteGuestTools(ref);
  if (info.isolated) {
    const owner = [...ipMapRows()].find((p) => refFor(p.name) === ref);
    if (owner) redialProjectSocket(owner.id); // carriers dialed before the relay was up are dead
  }
}

/** Write the VM's proxy environment file (and the named-route export Vite
 *  reads). Also refreshed when a VM starts: the file is written at create, so
 *  a supervisor upgrade that adds a variable (PI_PROXY, say) would otherwise
 *  never reach a project created before it. */
export async function writeGuestNetEnv(ref: string, project?: GuestProject): Promise<void> {
  const info = await driver.inspect(ref);
  const env = netEnvContent(info, project);
  const write = await repeatableGuestExec(
    ref,
    `mkdir -p $(dirname ${config.guestNetEnvFile}) && umask 077 && cat > ${config.guestNetEnvFile}`,
    { stdin: new TextEncoder().encode(env) },
  );
  if (write.exitCode !== 0) throw new Error(`net.env write failed: ${write.stderr}`);
}

/** After a supervisor restart: the old process's carriers are gone from this
 *  side but still sit idle in each VM's relay (vfkit does not forward the
 *  close), ahead of the fresh ones this process dials. Restart the relay and
 *  redial so in-VM programs see live carriers, not dead ones that reset their
 *  connections. */
export async function refreshGuestRelays(): Promise<void> {
  const rows = db.query<{ id: string; name: string }, []>(
    "SELECT id, name FROM projects WHERE state = 'running'").all();
  let next = 0;
  const worker = async () => {
    for (;;) {
      const row = rows[next++];
      if (!row) return;
      const ref = refFor(row.name);
      try {
        const info = await driver.inspect(ref);
        if (info.state !== "running" || !info.isolated) continue;
        await restartGuestRelay(ref, 5_000);
        redialProjectSocket(row.id);
      } catch (e) {
        console.error(`⚠ ${ref}: could not refresh the guest proxy relay: ${e instanceof Error ? e.message : e}`);
      }
    }
  };
  // A few at a time; one wedged VM must not delay the others.
  await Promise.all(Array.from({ length: Math.min(3, rows.length) }, worker));
}

/** Read the first request line of a new client and hand the connection to the
 *  matching loopback server. `knownProject` is set for a project's carriers;
 *  `onActive` fires when the first bytes arrive (the carrier is now in use). */
function acceptClient(socket: net.Socket, knownProject?: string, onActive?: () => void): void {
  let buf = Buffer.alloc(0);
  const onData = async (chunk: Buffer) => {
    if (onActive) { const f = onActive; onActive = undefined; f(); }
    buf = Buffer.concat([buf, chunk]);
    const nl = buf.indexOf("\r\n");
    if (nl === -1) { if (buf.length > 16384) socket.destroy(); return; }
    socket.off("data", onData);
    socket.pause();
    const [method, target] = buf.slice(0, nl).toString().split(" ");
    const ip = (socket.remoteAddress || "").replace(/^::ffff:/, "");
    // Over TCP only project VMs may use the proxy. It listens on every
    // interface, so this is what keeps the rest of the network from borrowing it.
    const owner = knownProject ?? (await projectForIp(ip))?.id;
    if (!owner) { socket.destroy(); return; }
    // network cut off: refuse the tunnel itself, before any TLS (the request is logged)
    if (isCutOff(owner)) {
      const rawPath = method === "CONNECT" ? "" : pathOfUrl(target);
      const red = redactUrl((rawPath && normalizeRequestPath(rawPath)) || rawPath);
      recordRequest(owner, {
        id: rid(), ts: Date.now(), method: method || "?", scheme: method === "CONNECT" ? "https" : "http",
        host: method === "CONNECT" ? canonicalHost(splitHostPort(target || "", 443).host) : hostOfUrl(target), path: red.path,
        status: 403, decision: "blocked", reqBytes: 0, respBytes: 0, durationMs: 0, error: CUTOFF_MESSAGE,
        ...(red.fp ? { urlFp: red.fp } : {}),
        ...(red.params.length ? { urlSecretParams: red.params } : {}),
      });
      try { socket.write(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nsadbox: ${CUTOFF_MESSAGE}\n`); socket.end(); } catch {}
      return;
    }
    const who = { clientIp: ip, projectId: knownProject };
    // <project>.sadbox.internal: another VM, reachable only through a link
    let asked = "";
    if (method === "CONNECT") asked = canonicalHost(splitHostPort(target || "", 443).host);
    else try { asked = canonicalHost(new URL(target || "").hostname); } catch {}
    if (linkTarget(asked) !== undefined) {
      carryLink(socket, buf, method, target || "", knownProject ?? (await projectForIp(ip))?.id ?? null);
      return;
    }
    if (method === "CONNECT") {
      const { host: rawHost, port: connectPort } = splitHostPort(target || "", 443);
      const host = canonicalHost(rawHost);
      try {
        const port = await serverForHost(host);
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        toLoopback(socket, port, { scheme: "https", ...who, connectHost: host, connectPort });
        // no manual resume — toLoopback's pipe() resumes the socket
      } catch {
        try { socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); socket.end(); } catch {}
      }
    } else {
      toLoopback(socket, httpPort, { scheme: "http", ...who }, buf);
    }
  };
  socket.on("data", onData);
  socket.on("error", () => {});
}

// ---- start ----
/** Mint certificates for the hosts already known (vault bindings, git
 *  remotes) so the first request to one does not wait for openssl. Wildcards
 *  and `*` cannot be minted and are skipped; anything else is minted lazily. */
function premintKnownHosts(): void {
  const hosts = new Set<string>();
  try {
    for (const r of db.query<{ host: string }, []>("SELECT DISTINCT host FROM secret_bindings").all()) hosts.add(r.host);
    for (const r of db.query<{ git_remote: string }, []>("SELECT git_remote FROM projects WHERE git_remote IS NOT NULL").all()) {
      try { hosts.add(canonicalHost(new URL(r.git_remote).hostname)); } catch {}
    }
  } catch { /* a fresh database: nothing to pre-mint */ }
  for (const h of hosts) premintHost(h);
}

let started = false;
export async function startProxy(): Promise<void> {
  if (started) return;
  await ensureCA(); // throws if openssl is missing -> caller logs, UI/API still run
  started = true;
  startRequestLog(); // persisted request log: prune to the retention window, hourly
  premintKnownHosts();

  httpServer = http.createServer(makeHandler("http"));
  httpServer.on("upgrade", makeUpgradeHandler("http"));
  await new Promise<void>((r) => httpServer!.listen(0, "127.0.0.1", () => r()));
  httpPort = (httpServer.address() as net.AddressInfo).port;

  // one socket per project (network-less VMs), plus TCP for legacy VMs that
  // still sit on a real network and are told apart by source address
  const ids = db.query<{ id: string }, []>("SELECT id FROM projects WHERE state != 'destroyed'").all();
  for (const { id } of ids) {
    try { openProjectSocket(id); } catch (e) { console.error(`⚠ proxy socket for ${id}: ${(e as Error).message}`); }
  }
  const proxy = net.createServer((socket) => acceptClient(socket));
  proxyServer = proxy;

  await refreshIpMap().catch(() => {});
  const bindHost = config.proxyHost || "0.0.0.0";
  proxy.on("error", (e) => console.error("sadbox proxy error:", (e as Error).message));
  proxy.listen(config.proxyPort, bindHost, () => {
    console.log(`sadbox proxy: ${ids.length} project socket(s) in ${runDir()}; ${bindHost}:${config.proxyPort} for VMs still on a network`);
    logEvent(null, "proxy.start", `${bindHost}:${config.proxyPort}`);
  });
  startWsSweeper();
}

/** Close the listeners (tests only: each test file starts its own proxy). The
 *  guest carriers and the request log are left alone; the next start re-dials. */
export function stopProxy(): void {
  if (wsSweeper) { clearInterval(wsSweeper); wsSweeper = null; }
  try { proxyServer?.close(); } catch {}
  proxyServer = null;
  try { httpServer?.close(); } catch {}
  httpServer = null;
  httpPort = 0;
  for (const s of hostServerInstances.values()) { try { s.close(); } catch {} }
  hostServerInstances.clear();
  hostServers.clear();
  started = false;
}
