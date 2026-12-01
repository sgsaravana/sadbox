// An empty project's workdir can become a repository later (git init from the
// page, or one cloned into it) and it can be given an origin in the terminal.
// The detail view follows the VM rather than the row a create wrote.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { getProject, projectDetails, refFor } from "./projects";

const WD = process.env.SADBOX_TEST_WORKDIR!;
const sh = (cwd: string, cmd: string) => Bun.spawnSync(["sh", "-c", cmd], { cwd });
const empty = (id: string) => {
  makeProject(id);
  db.query("UPDATE projects SET empty = 1 WHERE id = ?").run(id);
  return id;
};

beforeEach(() => {
  for (const e of readdirSync(WD)) rmSync(join(WD, e), { recursive: true, force: true });
});

describe("the workdir the VM reports", () => {
  test("a repository with an origin is adopted, and the project stops being empty", async () => {
    const id = empty("w1");
    writeFileSync(join(WD, "notes.md"), "x");
    sh(WD, "git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm i");
    sh(WD, "git remote add origin https://github.com/me/app.git");

    const d = await projectDetails(id);
    expect(d.git.repo).toBe(true);
    expect(d.git.origin).toBe("https://github.com/me/app.git");
    expect(d.git_remote).toBe("https://github.com/me/app.git");
    expect(d.source_kind).toBe("workdir");
    expect(getProject(id)).toMatchObject({ git_remote: "https://github.com/me/app.git", empty: 0 });
  }, 20_000);

  test("repositories cloned into a workdir that is not one are listed, not adopted", async () => {
    const id = empty("w2");
    mkdirSync(join(WD, "app"), { recursive: true });
    sh(join(WD, "app"), "git init -q -b main && git remote add origin https://gitlab.com/me/core.git");

    const d = await projectDetails(id);
    expect(d.git.repo).toBe(false);
    expect(d.git.repos).toEqual([{ dir: "app", branch: "main", remote: "https://gitlab.com/me/core.git" }]);
    expect(getProject(id)!.git_remote).toBeNull(); // a nested repository is not the project's
    expect(d.source_kind).toBe("empty");
  }, 20_000);

  test("a stopped VM's workdir is unknown, not empty", async () => {
    const id = empty("w3");
    const marker = join(WD, "..", `stopped-${refFor("proj-w3")}`);
    writeFileSync(marker, "");
    try {
      const d = await projectDetails(id);
      expect(d.git.repo).toBeNull();
      expect(d.git.origin).toBeNull();
      expect(d.git.repos).toEqual([]);
    } finally { rmSync(marker, { force: true }); }
  });
});
