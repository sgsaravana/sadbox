// Prometheus /metrics: bearer-token protected, off unless a token is set, and
// backed by the same project/resource data as the UI.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../config";
import { db } from "../db";
import { recordResourceSample } from "../core/resources";
import { makeProject } from "../../test/helpers";
import { startServer } from "./http";

const TOKEN = "metrics-test-token";
const ID = `metrics-test-${process.pid}`;
let previousToken: string | undefined;
let server: ReturnType<typeof startServer>;
let base = "";

beforeAll(() => {
  previousToken = config.metricsToken;
  config.port = 0;
  server = startServer();
  base = `http://localhost:${server.port}`;
});

beforeEach(() => { config.metricsToken = TOKEN; });
afterEach(() => { config.metricsToken = TOKEN; });

afterAll(() => {
  config.metricsToken = previousToken;
  server.stop(true);
  db.query("DELETE FROM resource_samples WHERE project_id = ?").run(ID);
  db.query("DELETE FROM projects WHERE id = ?").run(ID);
});

describe("/metrics", () => {
  test("is off when no token is configured", async () => {
    config.metricsToken = undefined;
    const r = await fetch(`${base}/metrics`);
    expect(r.status).toBe(404);
  });

  test("requires the bearer token", async () => {
    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    expect((await fetch(`${base}/metrics`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  });

  test("renders project and resource gauges in Prometheus format", async () => {
    makeProject(ID, "running");
    recordResourceSample(ID, {
      ts: 1_770_000_000_000, cpu: 12.5, memUsed: 1_048_576, memLimit: 4_194_304,
      diskUsed: 2_000, diskTotal: 8_000, netRx: 0, netTx: 0,
    }, 0);
    const r = await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const text = await r.text();
    expect(text).toContain('sadbox_build_info{version=');
    expect(text).toContain('sadbox_projects{state="running"}');
    expect(text).toContain(`sadbox_project_info{project="proj-${ID}",id="${ID}",state="running"} 1`);
    expect(text).toContain(`sadbox_project_cpu_percent{project="proj-${ID}",id="${ID}"} 12.5`);
    expect(text).toContain(`sadbox_project_memory_used_bytes{project="proj-${ID}",id="${ID}"} 1048576`);
    expect(text).toContain(`sadbox_project_resource_sample_timestamp_seconds{project="proj-${ID}",id="${ID}"} 1770000000`);
    expect(text).toContain("sadbox_pending_approvals 0");
  });
});
