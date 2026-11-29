// Host side of the A-01 spike: talk to a sadbox-agent in an Apple `container`
// VM over a published unix socket, exactly as the driver would.
import { agentClient, unixSocket, waitForAgent } from "../../src/driver/agent";

const which = process.argv[2] ?? "agent";
const sock = new URL(`./run/${which}.sock`, import.meta.url).pathname;
const t0 = performance.now();
const hello = await waitForAgent(unixSocket(sock), { timeoutMs: 10_000 });
console.log("hello", which, `${(performance.now() - t0).toFixed(1)}ms`, hello);

const client = agentClient(unixSocket(sock));
const r = await client.exec(["sh", "-c", "id -un; pwd; echo $PATH | cut -d: -f1-3"]);
console.log("exec", r.exitCode, JSON.stringify(r.stdout.trim()));

const big = await client.execCaptureBytes("head -c 1048576 /dev/zero | tr '\\0' x");
console.log("capture", big.exitCode, big.stdout.length);

const stdin = new TextEncoder().encode("hello from the host\n");
const cat = await client.execWithStdin("cat", stdin);
console.log("stdin", cat.exitCode, JSON.stringify(cat.stdout));

const stream = client.stream("sh -c 'printf one; sleep 0.1; printf two'");
let streamed = "";
stream.onData((c) => { streamed += new TextDecoder().decode(c); });
await new Promise<void>((resolve) => stream.onClose(resolve));
console.log("stream", JSON.stringify(streamed));
