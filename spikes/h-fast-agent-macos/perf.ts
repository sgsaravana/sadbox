// p50/p95: the agent over the published socket vs the `container exec` CLI.
import { agentClient, unixSocket } from "../../src/driver/agent";

const ref = process.argv[2] ?? "a01-spike";
const sock = new URL("./run/agent.sock", import.meta.url).pathname;
const client = agentClient(unixSocket(sock));
const N = 30;

const pct = (xs: number[], p: number) => xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(p * xs.length) - 1)]!;
const report = (name: string, xs: number[]) =>
  console.log(`${name.padEnd(22)} n=${xs.length} p50=${pct(xs, .5).toFixed(1)}ms p95=${pct(xs, .95).toFixed(1)}ms`);

await client.exec(["true"]); // warm the connection path
const agent: number[] = [];
for (let i = 0; i < N; i++) { const t = performance.now(); await client.exec(["true"]); agent.push(performance.now() - t); }
report("agent exec true", agent);

const cli: number[] = [];
for (let i = 0; i < N; i++) {
  const t = performance.now();
  const p = Bun.spawn(["container", "exec", ref, "true"], { stdout: "ignore", stderr: "ignore" });
  await p.exited;
  cli.push(performance.now() - t);
}
report("container exec true", cli);

const agentSh: number[] = [];
for (let i = 0; i < N; i++) { const t = performance.now(); await client.exec(["sh", "-c", "id -un"]); agentSh.push(performance.now() - t); }
report("agent sh -c id", agentSh);

const cliSh: number[] = [];
for (let i = 0; i < N; i++) {
  const t = performance.now();
  const p = Bun.spawn(["container", "exec", ref, "sh", "-c", "id -un"], { stdout: "ignore", stderr: "ignore" });
  await p.exited;
  cliSh.push(performance.now() - t);
}
report("container sh -c id", cliSh);
