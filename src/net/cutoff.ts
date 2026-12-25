// One-click network cutoff for a project VM. A VM has no network interface —
// the proxy is its only way out — so refusing everything here takes the VM
// fully offline: every request is refused before rules, approvals or
// credentials are looked at, and a CONNECT is refused before any TLS tunnel
// opens. Held approvals are denied at once. Kept in the projects row, so it
// survives restarts. A legacy VM still on the NAT network has its own route
// out and is not covered (the UI says so).
import { db, logEvent } from "../db";
import { clearProjectApprovals } from "./approvals";
import { publish } from "./events";
import { closeProjectSockets } from "./wsregistry";

export const CUTOFF_MESSAGE = "network is cut off for this VM";

type CutoffHook = (projectId: string, reason: string) => void;
const cutoffHooks = new Set<CutoffHook>();

/** A module that owns raw connections (project links) registers here so a
 *  cutoff can close them without importing this module's owners in a cycle. */
export function onCutoff(fn: CutoffHook): () => void {
  cutoffHooks.add(fn);
  return () => { cutoffHooks.delete(fn); };
}

export function isCutOff(projectId: string | null | undefined): boolean {
  if (!projectId) return false;
  return db.query<{ net_cutoff: number }, [string]>(
    "SELECT net_cutoff FROM projects WHERE id = ?",
  ).get(projectId)?.net_cutoff === 1;
}

export function setCutoff(projectId: string, on: boolean): boolean {
  const n = db.query("UPDATE projects SET net_cutoff = ? WHERE id = ? AND state != 'destroyed' RETURNING id")
    .all(on ? 1 : 0, projectId).length;
  if (!n) throw new Error("project not found");
  logEvent(projectId, on ? "net.cutoff" : "net.restore", on ? "all egress refused" : "egress follows the rules again");
  if (on) {
    clearProjectApprovals(projectId, "network cut off");
    closeProjectSockets(projectId, "cutoff"); // a live socket is not a request: close it now
    for (const fn of cutoffHooks) { try { fn(projectId, "cutoff"); } catch {} }
  }
  publish(projectId, { type: "cutoff", on });
  return on;
}
