// The backups routes: list what this machine keeps for a project, and put one
// back into its VM's workdir.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { config } from "../config";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { backupWorkdir, listBackups } from "../core/backups";
import { refFor } from "../core/projects";
import { startServer } from "./http";

const A = "bapi-a";
const WD = process.env.SADBOX_TEST_WORKDIR!;
let server: ReturnType<typeof startServer>;
let base = "";
let cookie = "";

beforeAll(async () => {
  config.port = 0;
  config.password = "backups-api-test-password";
  makeProject(A);
  db.query("UPDATE projects SET history_mounted = 1 WHERE id = ?").run(A);
  server = startServer();
  base = `http://localhost:${server.port}`;
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ password: config.password }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
});
afterAll(() => { server.stop(true); });

describe("/api/projects/:id/backups", () => {
  test("needs a session", async () => {
    expect((await fetch(`${base}/api/projects/${A}/backups`)).status).toBe(401);
  });

  test("lists the copies this machine holds, and restores one", async () => {
    for (const e of readdirSync(WD)) rmSync(join(WD, e), { recursive: true, force: true });
    for (const b of listBackups(A)) rmSync(b.path, { force: true });

    writeFileSync(join(WD, "doc.md"), "before\n");
    const b = await backupWorkdir({ projectId: A, ref: refFor(`proj-${A}`) });
    writeFileSync(join(WD, "doc.md"), "after\n");

    const list = await (await fetch(`${base}/api/projects/${A}/backups`, { headers: { cookie } })).json() as
      { dir: string; backups: { file: string; bytes: number }[] };
    expect(list.backups.map((x) => x.file)).toEqual([b!.file]);
    expect(list.dir).toEndWith(join("backups", "projects", A));

    const r = await fetch(`${base}/api/projects/${A}/backups/${encodeURIComponent(b!.file)}/restore`, {
      method: "POST", headers: { cookie, "content-type": "application/json", origin: base }, body: JSON.stringify({}),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true });
    expect(readFileSync(join(WD, "doc.md"), "utf8")).toBe("before\n");
  });

  test("a file name that is not a backup is refused", async () => {
    const r = await fetch(`${base}/api/projects/${A}/backups/${encodeURIComponent("../x.tar")}/restore`, {
      method: "POST", headers: { cookie, "content-type": "application/json", origin: base }, body: JSON.stringify({}),
    });
    expect(r.status).toBe(400); // a bad request, and the text says why
    expect((await r.json() as { error?: string }).error).toMatch(/not a backup file name/);
  });

  test("an unknown project is a 404", async () => {
    expect((await fetch(`${base}/api/projects/nope/backups`, { headers: { cookie } })).status).toBe(404);
  });
});

describe("/api/projects/:id/checkpoints", () => {
  test("creates, labels, pins, restores and deletes a checkpoint", async () => {
    for (const b of listBackups(A)) rmSync(b.path, { force: true });
    db.query("DELETE FROM workdir_checkpoints WHERE project_id = ?").run(A);
    writeFileSync(join(WD, "timeline.txt"), "v1\n");

    const created = await fetch(`${base}/api/projects/${A}/checkpoints`, {
      method: "POST", headers: { cookie, "content-type": "application/json", origin: base },
      body: JSON.stringify({ label: "Before demo" }),
    });
    expect(created.status).toBe(201);
    const { checkpoint } = await created.json() as { checkpoint: { file: string; label: string; trigger: string; pinned: boolean } };
    expect(checkpoint).toMatchObject({ label: "Before demo", trigger: "manual", pinned: false });

    const list = await (await fetch(`${base}/api/projects/${A}/checkpoints`, { headers: { cookie } })).json() as {
      checkpoints: { file: string; label: string; trigger: string; pinned: boolean }[];
    };
    expect(list.checkpoints.find((c) => c.file === checkpoint.file)).toMatchObject({
      label: "Before demo", trigger: "manual", pinned: false,
    });

    const patched = await fetch(`${base}/api/projects/${A}/checkpoints/${encodeURIComponent(checkpoint.file)}`, {
      method: "PATCH", headers: { cookie, "content-type": "application/json", origin: base },
      body: JSON.stringify({ label: "Release candidate", pinned: true }),
    });
    expect(patched.status).toBe(200);
    expect((await patched.json() as { checkpoint: { label: string; pinned: boolean } }).checkpoint)
      .toMatchObject({ label: "Release candidate", pinned: true });

    writeFileSync(join(WD, "timeline.txt"), "v2\n");
    const restored = await fetch(`${base}/api/projects/${A}/checkpoints/${encodeURIComponent(checkpoint.file)}/restore`, {
      method: "POST", headers: { cookie, "content-type": "application/json", origin: base }, body: "{}",
    });
    expect(restored.status).toBe(200);
    expect(readFileSync(join(WD, "timeline.txt"), "utf8")).toBe("v1\n");

    const deleted = await fetch(`${base}/api/projects/${A}/checkpoints/${encodeURIComponent(checkpoint.file)}`, {
      method: "DELETE", headers: { cookie, origin: base },
    });
    expect(deleted.status).toBe(200);
    expect(listBackups(A).some((c) => c.file === checkpoint.file)).toBe(false);
  });

  test("refuses a missing checkpoint and a non-backup name", async () => {
    expect((await fetch(`${base}/api/projects/${A}/checkpoints/nope.tar`, {
      method: "PATCH", headers: { cookie, "content-type": "application/json", origin: base }, body: JSON.stringify({ pinned: true }),
    })).status).toBe(404);
    expect((await fetch(`${base}/api/projects/${A}/checkpoints/${encodeURIComponent("../x.tar")}`, {
      method: "DELETE", headers: { cookie, origin: base },
    })).status).toBe(400);
  });
});
afterAll(() => { db.query("DELETE FROM workdir_checkpoints WHERE project_id = ?").run(A); });
