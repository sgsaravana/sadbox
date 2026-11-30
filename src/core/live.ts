// A-04: live push for the detail view. The page used to poll /resources every
// 1.5 s and /details every 4 s. Now it holds one SSE stream per open project:
// state changes are published the moment they happen (publishState, called by
// the core state updates), and the connection's ticker samples resources only
// while someone is listening. A page whose stream drops falls back to a 30 s
// poll (web/app.js).
export type LiveListener = (event: unknown) => void;

const listeners = new Map<string, Set<LiveListener>>();

export function subscribeLive(projectId: string, fn: LiveListener): () => void {
  let set = listeners.get(projectId);
  if (!set) listeners.set(projectId, (set = new Set()));
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (!set!.size) listeners.delete(projectId);
  };
}

export function publishLive(projectId: string, event: unknown): void {
  const set = listeners.get(projectId);
  if (!set) return;
  for (const fn of [...set]) { try { fn(event); } catch {} }
}

export const liveSubscribers = (projectId: string): number => listeners.get(projectId)?.size ?? 0;

/** A project row changed state (or failed): tell any open page at once, so the
 *  header and actions do not wait for the next sample. */
export function publishState(projectId: string, state: string, error: string | null = null): void {
  publishLive(projectId, { type: "state", state, error });
}
