// Host canonicalisation shared by the proxy, the rule engine, vault bindings
// and URL logging. A hostname is compared without case or a trailing root dot,
// and an IPv6 literal is compared in one canonical compressed form — otherwise
// a block rule or the self/LAN guard can be bypassed with an alternate spelling
// (`API.EXAMPLE.COM`, `example.com.`, `0:0:0:0:0:0:0:1`, `[::ffff:7f00:1]`).
import net from "node:net";

/** Canonical form of a single host (no scheme, path or port): lowercase,
 *  trailing dots removed, brackets/zone stripped, IPv6 compressed. */
export function canonicalHost(input: string): string {
  let s = String(input ?? "").trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  s = s.replace(/%.*$/, "").replace(/\.+$/, "");
  if (net.isIPv6(s)) {
    try { return new URL(`http://[${s}]/`).hostname.slice(1, -1); } catch { /* fall through */ }
  }
  return s;
}

/** Normalise a host as typed into a rule or binding: strips a scheme, path,
 *  query and port, then canonicalises the hostname. Keeps `*` patterns. */
export function normalizeHost(h: string): string {
  let s = String(h ?? "").trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/, 1)[0] ?? "";
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end >= 0) s = s.slice(1, end);
  } else if ((s.match(/:/g) || []).length === 1) {
    s = s.slice(0, s.indexOf(":"));
  }
  if (s.startsWith("*.")) return `*.${canonicalHost(s.slice(2))}`;
  return canonicalHost(s);
}

/** Does a rule's host pattern match this request host? Both sides are
 *  canonicalised, so case, a trailing dot and IPv6 spelling cannot evade it. */
export function hostMatch(pattern: string, host: string): boolean {
  const p = normalizeHost(pattern);
  const h = canonicalHost(host);
  if (p === "*") return true;
  if (p.startsWith("*.")) {
    const bare = p.slice(2);
    return h === bare || h.endsWith("." + bare);
  }
  return h === p;
}

/** The eight 16-bit groups of a canonical (or any valid) IPv6 literal. */
export function ipv6Bytes(host: string): number[] | null {
  const s = canonicalHost(host);
  if (!net.isIPv6(s)) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] => (part ? part.split(":").map((x) => parseInt(x, 16)) : []);
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (head.some((x) => !Number.isFinite(x)) || tail.some((x) => !Number.isFinite(x))) return null;
  const zero = 8 - head.length - tail.length;
  if (halves.length === 2 && zero < 0) return null;
  const groups = halves.length === 2 ? [...head, ...Array(zero).fill(0), ...tail] : head;
  const bytes: number[] = [];
  for (const g of groups) bytes.push((g >> 8) & 0xff, g & 0xff);
  return bytes.length === 16 ? bytes : null;
}
