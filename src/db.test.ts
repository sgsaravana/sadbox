// The schema is applied once per database, in one transaction, and recorded in
// PRAGMA user_version (S-03 follow-up). These tests drive it through real
// processes: the module caches the connection, so a second open has to be a
// second Bun.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, db } from "./db";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

/** Open src/db.ts in a fresh process against `dir`; return its user_version line. */
async function openIn(dataDir: string, body = ""): Promise<{ out: string; err: string; code: number }> {
  const script = `
    import { db } from ${JSON.stringify(join(import.meta.dir, "db.ts"))};
    ${body}
    console.log((db.query("PRAGMA user_version").get() as { user_version: number }).user_version);
  `;
  const p = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, SADBOX_DATA: dataDir },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trim(), err: err.trim(), code };
}

const tempData = () => {
  const d = mkdtempSync(join(tmpdir(), "sadbox-db-"));
  dirs.push(d);
  return d;
};

describe("the schema", () => {
  test("is recorded in PRAGMA user_version", () => {
    const v = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    expect(v).toBe(SCHEMA_VERSION);
  });

  test("a second start opens the same database without re-running the DDL", async () => {
    const data = tempData();
    const first = await openIn(data);
    expect(first).toMatchObject({ out: String(SCHEMA_VERSION), code: 0 });
    const second = await openIn(data);
    expect(second).toMatchObject({ out: String(SCHEMA_VERSION), code: 0 });
    expect(second.err).toBe("");
  });

  test("an older database is brought forward once", async () => {
    const data = tempData();
    expect((await openIn(data)).out).toBe(String(SCHEMA_VERSION));
    // simulate a database from before the gate: the version says "never applied"
    const reset = await openIn(data, `
      db.run("ALTER TABLE secrets DROP COLUMN note");
      db.run("ALTER TABLE projects DROP COLUMN empty");
      db.run("PRAGMA user_version = 0");
    `);
    expect(reset.code).toBe(0);
    const again = await openIn(data, `
      const cols = (t: string) => (db.query("PRAGMA table_info(" + t + ")").all() as { name: string }[]).map((c) => c.name);
      if (!cols("secrets").includes("note")) throw new Error("secrets.note was not added back");
      if (!cols("projects").includes("empty")) throw new Error("projects.empty was not added back");
    `);
    expect(again.err).toBe("");
    expect(again.out).toBe(String(SCHEMA_VERSION));
  }, 20_000);
});
