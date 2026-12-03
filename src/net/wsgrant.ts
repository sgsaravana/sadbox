// The per-project WebSocket grant: the second gate (after the deployment flag
// and before the protocol-scoped rule). Stored as an absolute epoch so a
// restart neither resets nor extends it, capped, and only settable through the
// host API/UI — a VM has no route to it.
import { config } from "../config";
import { wsEgressEnabled } from "../core/flags";
import { db, logEvent } from "../db";
import { publish } from "./events";

export function wsGrantUntil(projectId: string): number | null {
  return db.query<{ ws_egress_until: number | null }, [string]>(
    "SELECT ws_egress_until FROM projects WHERE id=? AND state != 'destroyed'",
  ).get(projectId)?.ws_egress_until ?? null;
}

export function wsGrantActive(projectId: string, now = Date.now()): boolean {
  if (!wsEgressEnabled()) return false;
  const until = wsGrantUntil(projectId);
  return !!until && until > now;
}

/** Set (minutes > 0) or revoke (0) a project's grant. Returns the new
 *  `ws_egress_until`, or null when it is off. Refuses when the deployment has
 *  not enabled the feature. */
export function setWsGrant(projectId: string, minutes: number): number | null {
  if (!wsEgressEnabled()) {
    throw new Error("outbound WebSockets are not enabled on this host (enable them in Settings → Features)");
  }
  const m = Math.max(0, Math.min(Math.round(minutes), config.wsMaxMin));
  const until = m ? Date.now() + m * 60_000 : null;
  const changed = db.query(
    "UPDATE projects SET ws_egress_until=? WHERE id=? AND state != 'destroyed' RETURNING id",
  ).all(until, projectId).length;
  if (!changed) throw new Error("project not found");
  logEvent(projectId, until ? "net.ws.enable" : "net.ws.disable",
    until ? `until ${new Date(until).toISOString()} (${m} min)` : "off");
  publish(projectId, { type: "ws", until });
  return until;
}
