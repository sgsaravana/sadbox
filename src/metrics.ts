// Prometheus text exposition for the supervisor. Scrapes are read-only and
// cheap: project state comes from SQLite, resources from the latest sample the
// supervisor already records every ~30 s, and nothing touches a VM.
import { statSync } from "fs";
import { dbPath, VERSION } from "./config";
import { listProjects } from "./core/projects";
import { latestResourceSample } from "./core/resources";
import { listPending } from "./net/approvals";

const METRIC_STATES = ["creating", "running", "stopped", "error"];

function labelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function labels(values: Record<string, string>): string {
  const entries = Object.entries(values);
  return entries.length ? `{${entries.map(([k, v]) => `${k}="${labelValue(v)}"`).join(",")}}` : "";
}

function numberValue(value: number): string {
  return Number.isFinite(value) ? String(value) : "NaN";
}

interface MetricSample {
  labels?: Record<string, string>;
  value: number;
}

function metric(out: string[], name: string, help: string, type: "gauge" | "counter", samples: MetricSample[]): void {
  out.push(`# HELP ${name} ${help}`);
  out.push(`# TYPE ${name} ${type}`);
  for (const sample of samples) out.push(`${name}${labels(sample.labels ?? {})} ${numberValue(sample.value)}`);
}

function bytesOfDatabase(): number | null {
  try { return statSync(dbPath()).size; } catch { return null; }
}

export function renderMetrics(): string {
  const out: string[] = [];
  const projects = listProjects();
  const counts = new Map<string, number>(METRIC_STATES.map((state) => [state, 0]));
  for (const p of projects) counts.set(p.state, (counts.get(p.state) ?? 0) + 1);

  metric(out, "sadbox_build_info", "Running sadbox version.", "gauge", [
    { labels: { version: VERSION }, value: 1 },
  ]);
  metric(out, "sadbox_up", "The supervisor is serving metrics.", "gauge", [{ value: 1 }]);
  metric(out, "sadbox_uptime_seconds", "Seconds since the supervisor started.", "gauge", [
    { value: process.uptime() },
  ]);
  metric(out, "sadbox_resident_memory_bytes", "Supervisor resident memory.", "gauge", [
    { value: process.memoryUsage().rss },
  ]);
  const dbBytes = bytesOfDatabase();
  if (dbBytes != null) {
    metric(out, "sadbox_database_size_bytes", "Supervisor SQLite database size.", "gauge", [{ value: dbBytes }]);
  }
  metric(out, "sadbox_projects", "Live projects by state.", "gauge",
    [...counts.entries()].map(([state, value]) => ({ labels: { state }, value })));
  metric(out, "sadbox_projects_total", "Live projects (not destroyed).", "gauge", [{ value: projects.length }]);
  metric(out, "sadbox_pending_approvals", "Network requests waiting for approval.", "gauge", [
    { value: listPending().length },
  ]);

  metric(out, "sadbox_project_info", "Project metadata; the value is always 1.", "gauge",
    projects.map((p) => ({
      labels: { project: p.name, id: p.id, state: p.state },
      value: 1,
    })));

  const projectLabels = (p: { name: string; id: string }) => ({ project: p.name, id: p.id });
  const cpu: MetricSample[] = [];
  const memUsed: MetricSample[] = [];
  const memLimit: MetricSample[] = [];
  const diskUsed: MetricSample[] = [];
  const diskTotal: MetricSample[] = [];
  const sampleTs: MetricSample[] = [];
  for (const p of projects) {
    const sample = latestResourceSample(p.id);
    if (!sample) continue;
    const l = projectLabels(p);
    sampleTs.push({ labels: l, value: sample.ts / 1000 });
    if (sample.cpu != null) cpu.push({ labels: l, value: sample.cpu });
    if (sample.memUsed != null) memUsed.push({ labels: l, value: sample.memUsed });
    if (sample.memLimit != null) memLimit.push({ labels: l, value: sample.memLimit });
    if (sample.diskUsed != null) diskUsed.push({ labels: l, value: sample.diskUsed });
    if (sample.diskTotal != null) diskTotal.push({ labels: l, value: sample.diskTotal });
  }
  metric(out, "sadbox_project_cpu_percent", "Latest sampled project CPU percentage.", "gauge", cpu);
  metric(out, "sadbox_project_memory_used_bytes", "Latest sampled project memory usage.", "gauge", memUsed);
  metric(out, "sadbox_project_memory_limit_bytes", "Project memory limit.", "gauge", memLimit);
  metric(out, "sadbox_project_disk_used_bytes", "Latest sampled workdir disk usage.", "gauge", diskUsed);
  metric(out, "sadbox_project_disk_total_bytes", "Workdir filesystem size.", "gauge", diskTotal);
  metric(out, "sadbox_project_resource_sample_timestamp_seconds", "Timestamp of the latest resource sample.", "gauge", sampleTs);

  return out.join("\n") + "\n";
}
