// Open outbound WebSocket sockets, per project. The proxy owns the sockets; the
// rule engine, the cutoff switch and the grant setter need to be able to close
// them without importing the proxy (which would be a cycle), so they call into
// this small registry.
export interface WsHandle {
  id: string;
  projectId: string;
  ruleId: string;
  host: string;
  path: string;
  openedAt: number;
  bytesIn: number;   // client -> upstream
  bytesOut: number;  // upstream -> client
  /** close and run the one-time bookkeeping (log, counters) */
  close: (reason: string) => void;
}

const byProject = new Map<string, Set<WsHandle>>();

export function registerSocket(h: WsHandle): () => void {
  let set = byProject.get(h.projectId);
  if (!set) { set = new Set(); byProject.set(h.projectId, set); }
  set.add(h);
  return () => {
    set!.delete(h);
    if (set!.size === 0) byProject.delete(h.projectId);
  };
}

export function socketsOf(projectId: string): WsHandle[] {
  return [...(byProject.get(projectId) ?? [])];
}

export function countSockets(projectId: string): number {
  return byProject.get(projectId)?.size ?? 0;
}

export function allSockets(): WsHandle[] {
  return [...byProject.values()].flatMap((s) => [...s]);
}

/** Every socket opened under a rule (its delete or replacement revokes them). */
export function closeSocketsForRule(ruleId: string, reason = "rule-gone"): void {
  for (const h of allSockets()) if (h.ruleId === ruleId) h.close(reason);
}

/** Every socket of a project (revoke, cutoff, destroy). */
export function closeProjectSockets(projectId: string, reason: string): void {
  for (const h of socketsOf(projectId)) h.close(reason);
}
