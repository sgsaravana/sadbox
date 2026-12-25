// Canonical request paths for the proxy. Rules and vault bindings match a path
// after one percent-decode and dot-segment resolution, and the upstream sees
// the same path; otherwise `/safe/../admin` could match a `/safe/*` allow while
// the app serves `/admin`.
export function normalizeRequestPath(raw: string): string | null {
  if (raw === "" || raw === "/") return "/";
  if (raw === "*") return "*";
  if (!raw.startsWith("/")) return null;
  const q = raw.indexOf("?");
  const rawPath = q === -1 ? raw : raw.slice(0, q);
  const search = q === -1 ? "" : raw.slice(q);
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return null; }
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  // Some servers treat a backslash as a separator, as browsers do.
  decoded = decoded.replace(/\\/g, "/");
  const parts = decoded.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") { out.pop(); continue; }
    out.push(part);
  }
  const trailing = decoded.endsWith("/") || decoded.endsWith("/.") || decoded.endsWith("/..");
  let path = "/" + out.join("/");
  if (trailing && path !== "/") path += "/";
  // decodeURI leaves `?` and `#`; they came from a percent-encoded path byte,
  // so put them back as escapes instead of turning them into query/fragment.
  path = encodeURI(path).replace(/\?/g, "%3F").replace(/#/g, "%23");
  return path + search;
}
