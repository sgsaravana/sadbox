// The host's side of the guest relay (A-02). A forward, a named route and a
// project link all need a byte pipe to one port on a VM's own loopback. Until
// v0.7 that pipe was an `exec` — `bun connect.js <port>` — so every connection
// (every asset of a page load, every WebSocket) started a process in the guest
// and paid the CLI/agent round trip for it.
//
// Now one root-owned relay (`bridge.js`, net/guest.ts) runs for the life of the
// VM. The host reaches it over the guest agent's `connect` and sends the port
// on the first line; the relay dials it and splices. That is one agent
// connection per request instead of one process, and nothing at all in the
// guest beyond the relay itself.
//
// There is deliberately no idle pool: a carrier carries exactly one connection
// and is not multiplexed, so pooling could only hide a local socket dial (well
// under a millisecond). The old `exec` path stays for VMs whose image has no
// guest agent (built before A-01) and behind SADBOX_PERSISTENT_RELAY=0.
import net from "node:net";
import { config } from "../config";
import { getDriver } from "../driver";
import type { ByteStream } from "../driver/types";
import { guestBridgePath, guestConnectCmd, startGuestBridge } from "./guest";

const driver = getDriver();

/** Refs whose relay is known to be running since this supervisor started. */
const running = new Set<string>();
/** A start in flight, so two connections at once start one relay, not two. */
const starting = new Map<string, Promise<void>>();

/** A ByteStream over a socket from the agent: bytes flow once `onData` is
 *  attached (the socket comes back paused), writes queue as usual. */
function socketStream(s: net.Socket): ByteStream {
  let data: (chunk: Uint8Array) => void = () => {};
  let closeCb: (() => void) | null = null;
  let closed = false;
  s.on("data", (b: Buffer) => data(b));
  s.on("error", () => {}); // "close" follows
  s.on("close", () => { closed = true; closeCb?.(); });
  return {
    write(chunk) { try { s.write(chunk); } catch {} },
    end() { try { s.end(); } catch {} },
    kill() { try { s.destroy(); } catch {} },
    onData(cb) { data = cb; s.resume(); },
    onClose(cb) { closeCb = cb; if (closed) cb(); },
  };
}

/** A connection to the relay socket. Null means this VM has no agent to carry
 *  one (an old image, or SADBOX_FAST_EXEC=0); a throw means the agent is there
 *  but nothing is listening on that socket yet (the relay is not started). */
function dial(ref: string): Promise<net.Socket | null> {
  if (!config.persistentRelay || !driver.connect) return Promise.resolve(null);
  return driver.connect(ref, guestBridgePath());
}

/** Start the relay unless it is already answering. Throws if it cannot. */
export async function ensureGuestBridge(ref: string): Promise<void> {
  if (!config.persistentRelay || !driver.connect) return;
  if (running.has(ref)) return;
  let p = starting.get(ref);
  if (!p) {
    p = startGuestBridge(ref)
      .then(() => { running.add(ref); })
      .finally(() => { starting.delete(ref); });
    starting.set(ref, p);
  }
  await p;
}

/** Forget that a VM's relay is running (it was stopped, rebuilt or destroyed). */
export const forgetGuestBridge = (ref: string) => { running.delete(ref); };

/** Start the relay in the background after a VM boots, so the first forward
 *  does not pay for it. Best-effort: the lazy path in guestRelayStream retries. */
export async function warmGuestBridge(ref: string): Promise<void> {
  if (!config.persistentRelay || !driver.connect) return;
  try {
    const s = await dial(ref);
    if (s) { s.destroy(); running.add(ref); return; }
    return; // no agent: this VM keeps the exec bridge, nothing to warm
  } catch { /* the relay is not started */ }
  running.delete(ref);
  try { await ensureGuestBridge(ref); } catch { /* the old exec path still works */ }
}

/** A byte pipe to `port` on the guest's loopback through the guest relay, or
 *  null when the relay is not available (caller falls back to `openGuestTunnel`). */
export async function guestRelayStream(ref: string, port: number): Promise<ByteStream | null> {
  if (!config.persistentRelay || !driver.connect) return null;
  let s: net.Socket | null;
  try {
    s = await dial(ref);
  } catch {
    // The agent is there but the relay is not (first use, or the VM restarted
    // under a stale "running" claim): start it and try once more.
    running.delete(ref);
    try { await ensureGuestBridge(ref); } catch { return null; }
    try { s = await dial(ref); } catch { return null; }
  }
  if (!s) return null; // no agent to carry it
  try {
    s.write(`${Math.trunc(port)}\n`);
  } catch {
    s.destroy();
    return null;
  }
  return socketStream(s);
}

/** A byte pipe to one guest port: the persistent relay when it is there,
 *  else the old one-process-per-connection `exec` bridge. */
export async function openGuestTunnel(ref: string, port: number): Promise<ByteStream> {
  const fast = await guestRelayStream(ref, port).catch(() => null);
  return fast ?? driver.stream(ref, guestConnectCmd(port));
}
