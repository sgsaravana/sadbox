import { beforeEach, describe, expect, test } from "bun:test";
import { config } from "../config";
import { db } from "../db";
import { invalidateProxyCaches } from "./cache";
import { encrypt } from "../crypto";
import { makeProject } from "../../test/helpers";
import {
  applyHeaders, createHeaderRule, createRule, deleteRule, evaluate, listHeaderRules, listRules, moveRule, purgeProjectNet,
  secretHeaderRuleNeedsHttps,
} from "./rules";

const A = makeProject("rules-a");
const B = makeProject("rules-b");
const req = (host: string, path = "/", method = "GET") => ({ host, path, method });

beforeEach(() => {
  db.run("DELETE FROM net_rules");
  db.run("DELETE FROM net_header_rules");
  db.run("DELETE FROM secrets");
});

/** A vault item the given projects have access to. */
function secret(id: string, value: string, projectIds: string[] = [A, B]) {
  db.query("INSERT INTO secrets (id, name, value_enc, delivery) VALUES (?, ?, ?, 'fetch')")
    .run(id, `S_${id}`, encrypt(value));
  for (const pid of projectIds) db.query("INSERT INTO project_secrets (project_id, secret_id) VALUES (?, ?)").run(pid, id);
  return id;
}

describe("createRule", () => {
  test("normalizes the host: case, scheme, path, port and trailing dot are stripped", () => {
    const r = createRule({ scope: "global", action: "allow", host: "  HTTPS://API.GitHub.com:443/repos " });
    expect(r.host).toBe("api.github.com");
    expect(r.scope).toBe("global");
    expect(r.project_id).toBeNull();
    expect(createRule({ scope: "global", action: "allow", host: "API.GitHub.com." }).host).toBe("api.github.com");
    expect(createRule({ scope: "global", action: "allow", host: "[0:0:0:0:0:0:0:1]" }).host).toBe("::1");
  });

  test("uppercases the method and blanks an empty path", () => {
    const r = createRule({ scope: "global", action: "block", host: "x.com", method: "post", path: "  " });
    expect(r.method).toBe("POST");
    expect(r.path).toBeNull();
  });

  test("rejects an empty host, a bad action, and a project rule without a project", () => {
    expect(() => createRule({ scope: "global", action: "allow", host: "  " })).toThrow(/host is required/);
    expect(() => createRule({ scope: "global", action: "maybe" as any, host: "x.com" })).toThrow(/action/);
    expect(() => createRule({ scope: "project", action: "allow", host: "x.com" })).toThrow(/projectId/);
  });

  test("a global rule ignores a stray projectId", () => {
    const r = createRule({ scope: "global", projectId: A, action: "allow", host: "x.com" });
    expect(r.project_id).toBeNull();
  });
});

describe("evaluate", () => {
  test("no matching rule asks (block-by-default)", () => {
    expect(evaluate(A, req("example.com")).decision).toBe("ask");
    createRule({ scope: "global", action: "allow", host: "other.com" });
    expect(evaluate(A, req("example.com")).decision).toBe("ask");
  });

  test("the agents' own hosts and update endpoints are allowed by default, but a block still wins", () => {
    expect(evaluate(A, req("api.anthropic.com", "/v1/messages", "POST")).decision).toBe("allow");
    expect(evaluate(A, req("claude.ai", "/install.sh")).decision).toBe("allow");
    expect(evaluate(A, req("downloads.claude.ai")).decision).toBe("allow");
    expect(evaluate(A, req("registry.npmjs.org", "/opencode-ai")).decision).toBe("allow");
    createRule({ scope: "global", action: "block", host: "api.anthropic.com" });
    expect(evaluate(A, req("api.anthropic.com", "/v1/messages", "POST")).decision).toBe("block");
    expect(evaluate(A, req("API.ANTHROPIC.COM", "/v1/messages", "POST")).decision).toBe("block");
    expect(evaluate(A, req("api.anthropic.com.", "/v1/messages", "POST")).decision).toBe("block");
  });

  test("an allow rule allows and reports which rule matched", () => {
    const r = createRule({ scope: "global", action: "allow", host: "example.com" });
    const v = evaluate(A, req("example.com"));
    expect(v.decision).toBe("allow");
    expect(v.rule?.id).toBe(r.id);
  });

  test("block wins over allow, whatever the scope or creation order", () => {
    createRule({ scope: "project", projectId: A, action: "allow", host: "example.com" });
    createRule({ scope: "global", action: "block", host: "*.example.com" });
    expect(evaluate(A, req("example.com")).decision).toBe("block");

    db.run("DELETE FROM net_rules");
    createRule({ scope: "project", projectId: A, action: "block", host: "example.com" });
    createRule({ scope: "global", action: "allow", host: "*" });
    expect(evaluate(A, req("example.com")).decision).toBe("block");
    expect(evaluate(A, req("elsewhere.com")).decision).toBe("allow");
  });

  test("host patterns: exact, *.suffix (incl. the bare domain) and *", () => {
    createRule({ scope: "global", action: "allow", host: "api.github.com" });
    expect(evaluate(A, req("api.github.com")).decision).toBe("allow");
    expect(evaluate(A, req("github.com")).decision).toBe("ask");
    expect(evaluate(A, req("x.api.github.com")).decision).toBe("ask");

    db.run("DELETE FROM net_rules");
    createRule({ scope: "global", action: "allow", host: "*.github.com" });
    expect(evaluate(A, req("github.com")).decision).toBe("allow");
    expect(evaluate(A, req("api.github.com")).decision).toBe("allow");
    expect(evaluate(A, req("a.b.github.com")).decision).toBe("allow");
    expect(evaluate(A, req("notgithub.com")).decision).toBe("ask");
    expect(evaluate(A, req("github.com.evil.io")).decision).toBe("ask");

    db.run("DELETE FROM net_rules");
    createRule({ scope: "global", action: "allow", host: "*" });
    expect(evaluate(A, req("anything.at.all")).decision).toBe("allow");
  });

  test("path: exact match, or prefix when the pattern ends in *", () => {
    createRule({ scope: "global", action: "allow", host: "x.com", path: "/v1/*" });
    expect(evaluate(A, req("x.com", "/v1/models")).decision).toBe("allow");
    expect(evaluate(A, req("x.com", "/v1/")).decision).toBe("allow");
    expect(evaluate(A, req("x.com", "/v2/models")).decision).toBe("ask");

    db.run("DELETE FROM net_rules");
    createRule({ scope: "global", action: "allow", host: "x.com", path: "/health" });
    expect(evaluate(A, req("x.com", "/health")).decision).toBe("allow");
    expect(evaluate(A, req("x.com", "/health/deep")).decision).toBe("ask");
    expect(evaluate(A, req("x.com", "/health?x=1")).decision).toBe("ask"); // query is part of the path
  });

  test("method restricts the rule, case-insensitively on the request side", () => {
    createRule({ scope: "global", action: "allow", host: "x.com", method: "get" });
    expect(evaluate(A, req("x.com", "/", "GET")).decision).toBe("allow");
    expect(evaluate(A, req("x.com", "/", "get")).decision).toBe("allow");
    expect(evaluate(A, req("x.com", "/", "POST")).decision).toBe("ask");
  });

  test("a narrow block carves an exception out of a broad allow", () => {
    createRule({ scope: "global", action: "allow", host: "x.com" });
    createRule({ scope: "global", action: "block", host: "x.com", path: "/admin*", method: "DELETE" });
    expect(evaluate(A, req("x.com", "/admin/users", "DELETE")).decision).toBe("block");
    expect(evaluate(A, req("x.com", "/admin/users", "GET")).decision).toBe("allow");
  });

  test("expired rules are ignored; unexpired timed rules apply", () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    createRule({ scope: "global", action: "block", host: "x.com", expiresAt: past });
    expect(evaluate(A, req("x.com")).decision).toBe("ask");
    createRule({ scope: "global", action: "allow", host: "x.com", expiresAt: future });
    expect(evaluate(A, req("x.com")).decision).toBe("allow");
  });

  test("project rules apply only to their project; globals to everyone", () => {
    createRule({ scope: "project", projectId: A, action: "allow", host: "a-only.com" });
    createRule({ scope: "global", action: "allow", host: "shared.com" });
    expect(evaluate(A, req("a-only.com")).decision).toBe("allow");
    expect(evaluate(B, req("a-only.com")).decision).toBe("ask");
    expect(evaluate(B, req("shared.com")).decision).toBe("allow");
  });

  test("an unknown source (no project) is judged by global rules only", () => {
    createRule({ scope: "project", projectId: A, action: "allow", host: "a-only.com" });
    createRule({ scope: "global", action: "allow", host: "shared.com" });
    expect(evaluate(null, req("a-only.com")).decision).toBe("ask");
    expect(evaluate(null, req("shared.com")).decision).toBe("allow");
  });
});

describe("listing and cleanup", () => {
  test("listRules: globals only without a project, globals + own with one", () => {
    createRule({ scope: "global", action: "allow", host: "g.com" });
    createRule({ scope: "project", projectId: A, action: "allow", host: "a.com" });
    createRule({ scope: "project", projectId: B, action: "allow", host: "b.com" });
    expect(listRules().map((r) => r.host)).toEqual(["g.com"]);
    expect(listRules(A).map((r) => r.host).sort()).toEqual(["a.com", "g.com"]);
  });

  test("deleteRule removes it from evaluation", () => {
    const r = createRule({ scope: "global", action: "allow", host: "x.com" });
    deleteRule(r.id);
    expect(evaluate(A, req("x.com")).decision).toBe("ask");
  });

  test("purgeProjectNet drops that project's rules and header rules, nothing else", () => {
    createRule({ scope: "project", projectId: A, action: "allow", host: "a.com" });
    createRule({ scope: "project", projectId: B, action: "allow", host: "b.com" });
    createRule({ scope: "global", action: "allow", host: "g.com" });
    createHeaderRule({ scope: "project", projectId: A, host: "a.com", direction: "request", op: "remove", header: "X-A" });
    createHeaderRule({ scope: "global", host: "g.com", direction: "request", op: "remove", header: "X-G" });
    purgeProjectNet(A);
    expect(listRules(A).map((r) => r.host)).toEqual(["g.com"]);
    expect(listRules(B).map((r) => r.host).sort()).toEqual(["b.com", "g.com"]);
    expect(listHeaderRules(A).map((r) => r.header)).toEqual(["X-G"]);
  });
});

describe("createHeaderRule", () => {
  const base = { scope: "global" as const, host: "x.com", direction: "request" as const, header: "X-T" };

  test("validates direction, op, header name, and that set has a value", () => {
    expect(() => createHeaderRule({ ...base, op: "set", value: "v", direction: "sideways" as any })).toThrow(/direction/);
    expect(() => createHeaderRule({ ...base, op: "replace" as any, value: "v" })).toThrow(/op/);
    expect(() => createHeaderRule({ ...base, op: "set", value: "v", header: "  " })).toThrow(/header name/);
    expect(() => createHeaderRule({ ...base, op: "set" })).toThrow(/value or a secret/);
    expect(() => createHeaderRule({ ...base, op: "set", valueSecretId: "nope" })).toThrow(/vault item not found/);
  });

  test("a secret-backed rule stores the reference, not a value, and lists the secret's name", () => {
    const sid = secret("g1", "tok");
    const r = createHeaderRule({ ...base, op: "set", value: "ignored", valueSecretId: sid });
    expect(r.value).toBeNull();
    expect(r.value_secret_id).toBe(sid);
    expect(r.value_secret_name).toBe("S_g1");
  });

  test("a project's rule may only use an item that project has access to", () => {
    const sid = secret("pa", "tok", [A]);
    expect(() => createHeaderRule({ ...base, scope: "project", projectId: B, op: "set", valueSecretId: sid }))
      .toThrow(/no access/);
    expect(createHeaderRule({ ...base, scope: "project", projectId: A, op: "set", valueSecretId: sid }).value_secret_id)
      .toBe(sid);
    // a global rule may name it; it fills the header only where there is access
    expect(createHeaderRule({ ...base, op: "set", valueSecretId: sid }).value_secret_id).toBe(sid);
  });

  test("remove discards any value or secret given", () => {
    const sid = secret("g2", "tok");
    const r = createHeaderRule({ ...base, op: "remove", value: "v", valueSecretId: sid });
    expect(r.value).toBeNull();
    expect(r.value_secret_id).toBeNull();
  });

  test("a response header rule cannot use a vault secret", () => {
    const sid = secret("g3", "tok");
    expect(() => createHeaderRule({ ...base, direction: "response", op: "set", valueSecretId: sid }))
      .toThrow(/response header rule cannot use a vault secret/);
  });
});

describe("applyHeaders", () => {
  test("set adds or overwrites, under the lowercased name", () => {
    createHeaderRule({ scope: "global", host: "x.com", direction: "request", op: "set", header: "X-Token", value: "abc" });
    const h: Record<string, unknown> = { "X-TOKEN": "old", accept: "*/*" };
    applyHeaders(A, "x.com", "request", h);
    expect(h).toEqual({ "x-token": "abc", accept: "*/*" });
  });

  test("remove deletes case-insensitively", () => {
    createHeaderRule({ scope: "global", host: "x.com", direction: "request", op: "remove", header: "cookie" });
    const h: Record<string, unknown> = { Cookie: "a=1", accept: "*/*" };
    applyHeaders(A, "x.com", "request", h);
    expect(h).toEqual({ accept: "*/*" });
  });

  test("a secret-backed request header only applies over https, and never on a response", () => {
    const sid = secret("g4", "super-secret-value");
    createHeaderRule({ scope: "global", host: "x.com", direction: "request", op: "set", header: "X-Token", valueSecretId: sid });
    expect(secretHeaderRuleNeedsHttps(A, "x.com")).toBe(true);
    expect(secretHeaderRuleNeedsHttps(A, "X.COM.")).toBe(true);
    const plain: Record<string, unknown> = {};
    applyHeaders(A, "x.com", "request", plain, "http");
    expect(plain).toEqual({});
    const tls: Record<string, unknown> = {};
    applyHeaders(A, "x.com", "request", tls, "https");
    expect(tls).toEqual({ "x-token": "super-secret-value" });

    // a legacy response secret row is ignored even if it predates validation
    const legacy = createHeaderRule({ scope: "global", host: "y.com", direction: "request", op: "set", header: "X-Leak", valueSecretId: sid });
    db.query("UPDATE net_header_rules SET direction = 'response' WHERE id = ?").run(legacy.id);
    invalidateProxyCaches();
    const response: Record<string, unknown> = {};
    applyHeaders(A, "y.com", "response", response, "https");
    expect(response).toEqual({});
  });

  test("only rules for the matching direction and host apply", () => {
    createHeaderRule({ scope: "global", host: "*.x.com", direction: "response", op: "set", header: "X-R", value: "1" });
    const reqH: Record<string, unknown> = {};
    applyHeaders(A, "api.x.com", "request", reqH);
    expect(reqH).toEqual({});
    const other: Record<string, unknown> = {};
    applyHeaders(A, "y.com", "response", other);
    expect(other).toEqual({});
    const hit: Record<string, unknown> = {};
    applyHeaders(A, "api.x.com", "response", hit);
    expect(hit).toEqual({ "x-r": "1" });
  });

  test("project header rules do not leak to other projects or unknown sources", () => {
    createHeaderRule({ scope: "project", projectId: A, host: "x.com", direction: "request", op: "set", header: "X-A", value: "1" });
    const a: Record<string, unknown> = {}, b: Record<string, unknown> = {}, none: Record<string, unknown> = {};
    applyHeaders(A, "x.com", "request", a);
    applyHeaders(B, "x.com", "request", b);
    applyHeaders(null, "x.com", "request", none);
    expect(a).toEqual({ "x-a": "1" });
    expect(b).toEqual({});
    expect(none).toEqual({});
  });

  test("a secret-backed value is decrypted at apply time", () => {
    const sid = secret("g3", "Bearer real-token");
    createHeaderRule({ scope: "global", host: "api.x.com", direction: "request", op: "set", header: "Authorization", valueSecretId: sid });
    const h: Record<string, unknown> = { authorization: "Bearer placeholder" };
    applyHeaders(A, "api.x.com", "request", h);
    expect(h.authorization).toBe("Bearer real-token");
  });

  test("a deleted secret leaves the header untouched rather than blanking it", () => {
    const sid = secret("g4", "tok");
    createHeaderRule({ scope: "global", host: "x.com", direction: "request", op: "set", header: "Authorization", valueSecretId: sid });
    db.query("DELETE FROM secrets WHERE id=?").run(sid);
    const h: Record<string, unknown> = { authorization: "original" };
    applyHeaders(A, "x.com", "request", h);
    expect(h.authorization).toBe("original");
  });

  test("an item is resolved only in projects with access to it, even from a global rule", () => {
    const sid = secret("pb", "b-token", [B]);
    // bypass createHeaderRule's guard to simulate a stale/hand-edited row
    db.query(
      `INSERT INTO net_header_rules (id, scope, project_id, host, direction, op, header, value_secret_id)
       VALUES ('leak', 'global', NULL, 'x.com', 'request', 'set', 'Authorization', ?)`,
    ).run(sid);
    const a: Record<string, unknown> = {}, b: Record<string, unknown> = {};
    applyHeaders(A, "x.com", "request", a);
    applyHeaders(B, "x.com", "request", b);
    expect(a).toEqual({});
    expect(b).toEqual({ authorization: "b-token" });
  });
});

describe("moveRule", () => {
  test("project → global: same action/host/path/expiry, now applies to every project", () => {
    const exp = new Date(Date.now() + 60_000).toISOString();
    const r = createRule({ scope: "project", projectId: A, action: "allow", host: "pypi.org", path: "/simple/*", expiresAt: exp });
    const m = moveRule(r.id, "global");
    expect(m).toMatchObject({ id: r.id, scope: "global", project_id: null, host: "pypi.org", path: "/simple/*", expires_at: exp });
    expect(evaluate(B, req("pypi.org", "/simple/x")).decision).toBe("allow");
  });

  test("global → project: only that project keeps it", () => {
    const r = createRule({ scope: "global", action: "block", host: "ads.example" });
    moveRule(r.id, "project", A);
    expect(evaluate(A, req("ads.example")).decision).toBe("block");
    expect(evaluate(B, req("ads.example")).decision).toBe("ask");
  });

  test("a permanent twin in the target scope absorbs the move instead of duplicating", () => {
    const g = createRule({ scope: "global", action: "allow", host: "github.com" });
    const p = createRule({ scope: "project", projectId: A, action: "allow", host: "github.com" });
    expect(moveRule(p.id, "global").id).toBe(g.id);
    expect(listRules().filter((r) => r.host === "github.com").length).toBe(1);
  });

  test("moving to where it already is changes nothing; bad input is refused", () => {
    const r = createRule({ scope: "project", projectId: A, action: "allow", host: "x.org" });
    expect(moveRule(r.id, "project", A)).toEqual(r);
    expect(() => moveRule(r.id, "project")).toThrow(/needs the project/);
    expect(() => moveRule(r.id, "nowhere" as any)).toThrow(/scope/);
    expect(() => moveRule("missing", "global")).toThrow(/not found/);
  });
});

describe("vault rules: a proxy item allows the hosts it is bound to", () => {
  function bound(id: string, host: string, opts: { path?: string; method?: string; expiresAt?: string; mode?: string; projectIds?: string[] } = {}) {
    if (!db.query("SELECT 1 FROM secrets WHERE id=?").get(id)) secret(id, "real", opts.projectIds ?? [A]);
    db.query("UPDATE secrets SET delivery=? WHERE id=?").run(opts.mode ?? "proxy", id);
    db.query("INSERT INTO secret_bindings (id, secret_id, host, path, method, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`b${Math.random().toString(36).slice(2, 9)}`, id, host, opts.path ?? null, opts.method ?? null, opts.expiresAt ?? null);
  }

  test("a project with access is allowed to the bound host, unauthenticated requests too", () => {
    bound("gh", "github.com");
    const v = evaluate(A, req("github.com", "/o/r.git/info/refs?service=git-upload-pack"));
    expect(v.decision).toBe("allow");
    expect(v.rule?.source).toBe("vault");
    expect(v.rule?.secret_name).toBe("S_gh");
    expect(evaluate(A, req("api.github.com")).decision).toBe("ask"); // only what it is bound to
  });

  test("only projects with access, only proxy items", () => {
    bound("gh", "github.com");
    expect(evaluate(B, req("github.com")).decision).toBe("ask");
    bound("f", "fetch.example", { mode: "fetch" });
    expect(evaluate(A, req("fetch.example")).decision).toBe("ask");
    expect(evaluate(null, req("github.com")).decision).toBe("ask");
  });

  test("the binding's path (query string ignored), method and expiry narrow it", () => {
    bound("x", "api.example", { path: "/v1/*", method: "POST" });
    expect(evaluate(A, req("api.example", "/v1/a?q=1", "POST")).decision).toBe("allow");
    expect(evaluate(A, req("api.example", "/v1/a", "GET")).decision).toBe("ask");
    expect(evaluate(A, req("api.example", "/v2/a", "POST")).decision).toBe("ask");
    bound("old", "old.example", { expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(evaluate(A, req("old.example")).decision).toBe("ask");
  });

  test("the rules people write decide first: a block wins, an own allow is reported", () => {
    bound("gh", "github.com");
    const allow = createRule({ scope: "project", projectId: A, action: "allow", host: "github.com" });
    expect(evaluate(A, req("github.com")).rule?.id).toBe(allow.id);
    createRule({ scope: "global", action: "block", host: "*.github.com" });
    expect(evaluate(A, req("github.com")).decision).toBe("block");
  });

  test("listRules shows them for the project, read-only and labelled; gone with the access", () => {
    bound("gh", "github.com");
    const shown = listRules(A).filter((r) => r.source === "vault");
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ scope: "project", project_id: A, action: "allow", host: "github.com", note: "vault item S_gh" });
    expect(shown[0].id.startsWith("vault-")).toBe(true);
    expect(listRules().some((r) => r.source === "vault")).toBe(false);
    expect(listRules(B).some((r) => r.source === "vault")).toBe(false);
    db.query("DELETE FROM project_secrets WHERE project_id=? AND secret_id='gh'").run(A);
    expect(listRules(A).some((r) => r.source === "vault")).toBe(false);
    expect(evaluate(A, req("github.com")).decision).toBe("ask");
  });
});

describe("protocol-scoped rules (outbound WebSockets)", () => {
  const wsReq = (host: string, path = "/") => ({ host, path, method: "GET", protocol: "ws" as const });
  const soon = (min = 5) => new Date(Date.now() + min * 60_000).toISOString();

  test("an HTTP allow does not authorise a socket, and a socket allow does not authorise HTTP", () => {
    createRule({ scope: "project", projectId: A, action: "allow", host: "api.example" });
    expect(evaluate(A, { ...req("api.example"), protocol: "ws" }).decision).toBe("ask");

    createRule({ scope: "project", projectId: A, action: "allow", host: "rt.example", protocol: "ws", expiresAt: soon() });
    expect(evaluate(A, wsReq("rt.example")).decision).toBe("allow");
    expect(evaluate(A, req("rt.example")).decision).toBe("ask");
  });

  test("'any' covers both; a block covers every protocol", () => {
    createRule({ scope: "project", projectId: A, action: "allow", host: "both.example", protocol: "any", expiresAt: soon() });
    expect(evaluate(A, req("both.example")).decision).toBe("allow");
    expect(evaluate(A, wsReq("both.example")).decision).toBe("allow");

    createRule({ scope: "global", action: "block", host: "*.bad.example" });
    expect(evaluate(A, req("x.bad.example")).decision).toBe("block");
    expect(evaluate(A, wsReq("x.bad.example")).decision).toBe("block");
  });

  test("a WS allow needs an exact host or *.suffix, and a bounded expiry", () => {
    expect(() => createRule({ scope: "global", action: "allow", host: "*", protocol: "ws", expiresAt: soon() })).toThrow(/exact host/);
    expect(() => createRule({ scope: "global", action: "allow", host: "*", protocol: "any", expiresAt: soon() })).toThrow(/exact host/);
    expect(() => createRule({ scope: "global", action: "allow", host: "a.example", protocol: "ws" })).toThrow(/expiry/);
    expect(() => createRule({
      scope: "global", action: "allow", host: "a.example", protocol: "ws", expiresAt: soon(config.wsMaxMin + 5),
    })).toThrow(/longer/);
    expect(createRule({ scope: "global", action: "allow", host: "*.example", protocol: "ws", expiresAt: soon() }).protocol).toBe("ws");
    // a block may be a catch-all and needs no expiry
    expect(createRule({ scope: "global", action: "block", host: "*" }).protocol).toBe("any");
  });

  test("the agents' hosts and vault bindings stay HTTP-only", () => {
    expect(evaluate(A, req("api.anthropic.com")).decision).toBe("allow");
    expect(evaluate(A, wsReq("api.anthropic.com")).decision).toBe("ask");

    secret("gh", "real", [A]);
    db.query("UPDATE secrets SET delivery='proxy' WHERE id='gh'").run();
    db.query("INSERT INTO secret_bindings (id, secret_id, host) VALUES ('b-gh', 'gh', 'github.com')").run();
    invalidateProxyCaches();
    expect(evaluate(A, req("github.com")).decision).toBe("allow");
    expect(evaluate(A, wsReq("github.com")).decision).toBe("ask");
  });

  test("moving a rule keeps its protocol", () => {
    const r = createRule({ scope: "project", projectId: A, action: "allow", host: "rt.example", protocol: "ws", expiresAt: soon() });
    expect(moveRule(r.id, "global").protocol).toBe("ws");
  });
});
