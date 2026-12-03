// What a WebSocket URL looks like in the request log, and what it must not
// look like. Handshakes routinely carry a credential in the query (`?token=…`,
// `?apikey=…`, a presigned `X-Amz-Signature`) or in a path segment; the proxy
// needs the raw URL for rule matching and for the upstream, but its own copies
// (the log, the live feed, the approval prompt) keep the shape and drop the
// values.
//
// Every query value is masked, not just the plausible ones: an unrecognised
// parameter name is not a reason to trust its value. The narrower credential
// test is only used to flag a row and to decide whether `block` applies.
import { fingerprint } from "../crypto";

const CREDENTIAL_NAMES = new Set([
  "token", "access_token", "access-token", "refresh_token", "id_token",
  "api_key", "api-key", "apikey", "key", "secret", "client_secret",
  "sig", "signature", "auth", "authorization", "session", "sessionid",
  "password", "passwd", "jwt", "code", "ticket",
]);

/** A parameter/value that reads as a credential rather than data. */
export function looksLikeCredential(name: string, value: string): boolean {
  const n = name.trim().toLowerCase();
  if (CREDENTIAL_NAMES.has(n)) return true;
  if (n.startsWith("x-amz-") || n.startsWith("x-goog-")) return true;
  return highEntropy(value);
}

/** Long, mixed, and of the shape a token has. Deliberately conservative: it
 *  only masks, so a false positive costs readability, never correctness. */
function highEntropy(v: string): boolean {
  if (v.length < 20 || v.length > 4096) return false;
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(v)) return false;
  return /\d/.test(v) && /[A-Za-z]/.test(v);
}

export interface RedactedUrl {
  /** the origin-form path with values replaced; safe to log and display */
  path: string;
  /** parameter names (or "path") that looked credential-like */
  params: string[];
  /** a keyed fingerprint of the masked values, or null when nothing was masked */
  fp: string | null;
}

/** Redact a WebSocket request target (origin-form `/path?query`). */
export function redactUrl(raw: string): RedactedUrl {
  const q = raw.indexOf("?");
  const pathname = q === -1 ? raw : raw.slice(0, q);
  const query = q === -1 ? "" : raw.slice(q + 1);
  const params = new Set<string>();
  const masked: string[] = [];

  const segments = pathname.split("/").map((seg) => {
    if (seg && highEntropy(seg)) {
      params.add("path");
      masked.push(seg);
      return "<redacted>";
    }
    return seg;
  });

  const pairs = query
    ? query.split("&").filter(Boolean).map((pair) => {
        const eq = pair.indexOf("=");
        if (eq === -1) return pair; // a bare flag, no value to mask
        const name = pair.slice(0, eq);
        const value = pair.slice(eq + 1);
        if (looksLikeCredential(name, value)) params.add(name);
        masked.push(value);
        return `${name}=…`;
      })
    : [];

  const path = segments.join("/") + (pairs.length ? `?${pairs.join("&")}` : "");
  return { path, params: [...params], fp: masked.length ? fingerprint(masked.join("\n")) : null };
}
