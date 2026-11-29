import { agentClient, unixSocket, waitForAgent } from "../../src/driver/agent";
const sock = new URL(`./run/${process.argv[2] ?? "exec"}.sock`, import.meta.url).pathname;
const t = performance.now();
try {
  const h = await waitForAgent(unixSocket(sock), { timeoutMs: Number(process.argv[3] ?? 1500), attemptMs: 400 });
  console.log("UP", `${(performance.now() - t).toFixed(0)}ms`, h.agent);
} catch (e) {
  console.log("DOWN", `${(performance.now() - t).toFixed(0)}ms`, (e as Error).message.slice(0, 80));
}
