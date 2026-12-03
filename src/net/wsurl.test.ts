import { describe, expect, test } from "bun:test";
import { looksLikeCredential, redactUrl } from "./wsurl";

describe("redactUrl", () => {
  test("keeps the path and parameter names, masks every query value", () => {
    const r = redactUrl("/socket?token=abc123&vsn=1.0.0");
    expect(r.path).toBe("/socket?token=…&vsn=…");
    expect(r.params).toEqual(["token"]);
    expect(r.fp).toMatch(/^[0-9a-f]{12}$/);
  });

  test("flags a known name even with a short value, and a high-entropy unknown one", () => {
    expect(redactUrl("/ws?apikey=x").params).toEqual(["apikey"]);
    const r = redactUrl(`/ws?x=${"a1".repeat(16)}`);
    expect(r.params).toEqual(["x"]);
  });

  test("masks a credential-looking path segment", () => {
    const r = redactUrl(`/ws/${"0123456789abcdef".repeat(2)}`);
    expect(r.path).toBe("/ws/<redacted>");
    expect(r.params).toEqual(["path"]);
    expect(r.fp).not.toBeNull();
  });

  test("no query and an ordinary path: nothing masked, no fingerprint", () => {
    const r = redactUrl("/realtime/chat");
    expect(r).toEqual({ path: "/realtime/chat", params: [], fp: null });
  });

  test("a bare query flag is kept; the same values give the same fingerprint", () => {
    expect(redactUrl("/ws?debug").path).toBe("/ws?debug");
    const a = redactUrl("/ws?token=one").fp;
    const b = redactUrl("/ws?token=one").fp;
    const c = redactUrl("/ws?token=two").fp;
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("looksLikeCredential", () => {
  test("names and shapes", () => {
    expect(looksLikeCredential("token", "1")).toBe(true);
    expect(looksLikeCredential("X-Amz-Signature", "abc")).toBe(true);
    expect(looksLikeCredential("v", "1")).toBe(false);
    expect(looksLikeCredential("q", "a1".repeat(15))).toBe(true);
    expect(looksLikeCredential("q", "short")).toBe(false);
  });
});
