// PTY through the agent: output, window size and exit.
import { agentClient, unixSocket } from "../../src/driver/agent";
const sock = new URL("./run/agent.sock", import.meta.url).pathname;
const client = agentClient(unixSocket(sock));
const term = client.terminal(["sh", "-c", "stty size; printf hi; sleep 0.2"], { cols: 100, rows: 40 });
let out = "";
term.onData((c) => { out += new TextDecoder().decode(c); });
await new Promise<void>((resolve) => term.onExit(resolve));
console.log("pty", JSON.stringify(out));

const t2 = client.terminal(["sh", "-c", "sleep 1; printf again"], { cols: 80, rows: 24 });
let out2 = "";
let resized = false;
t2.onData((c) => { out2 += new TextDecoder().decode(c); if (!resized) { resized = true; t2.resize(120, 50); } });
await new Promise<void>((resolve) => t2.onExit(resolve));
console.log("resize", resized, JSON.stringify(out2));
