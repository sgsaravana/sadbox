import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { makeProject } from "../../test/helpers";
import { getProject, projectEvents, redactRemoteUrl, refFor, remoteAdoption, reposFromProbe, setGitRemote, sourceKindOf } from "./projects";

const WD = process.env.SADBOX_TEST_WORKDIR!;
const git = (...args: string[]) => Bun.spawnSync(["git", "-C", WD, ...args]).stdout.toString().trim();
const stopped = (id: string) => join(process.env.SADBOX_TEST_WORKDIR!, "..", `stopped-${refFor(`proj-${id}`)}`);

beforeEach(() => {
  for (const e of readdirSync(WD)) rmSync(join(WD, e), { recursive: true, force: true });
  Bun.spawnSync(["git", "-C", WD, "init", "-q"]);
});

describe("setGitRemote", () => {
  test("adds origin to a VM created without one, and records it", async () => {
    const id = makeProject("gr1");
    expect(await setGitRemote(id, { remote: "https://github.com/o/r.git" }))
      .toEqual({ git_remote: "https://github.com/o/r.git", git_remote_has_credentials: false, has_git_token: false });
    expect(git("remote", "get-url", "origin")).toBe("https://github.com/o/r.git");
    expect(getProject(id)!.git_remote).toBe("https://github.com/o/r.git");
  });

  test("changes an existing origin", async () => {
    const id = makeProject("gr2");
    git("remote", "add", "origin", "https://example.com/old.git");
    await setGitRemote(id, { remote: "https://example.com/new.git" });
    expect(git("remote", "get-url", "origin")).toBe("https://example.com/new.git");
  });

  test("credentials in a remote URL never reach the event log", async () => {
    const id = makeProject("gr-redact");
    const remote = "https://user:ghp_abcdefghijklmnopqrstuvwxyz@github.com/o/r.git?access_token=opaque-secret";
    expect(await setGitRemote(id, { remote })).toEqual({
      git_remote: "https://***@github.com/o/r.git?access_token=…",
      git_remote_has_credentials: true,
      has_git_token: false,
    });
    const detail = projectEvents(id).filter((e) => e.type === "git.remote").at(-1)!.detail;
    expect(detail).toContain("https://***@github.com/o/r.git?access_token=…");
    expect(detail).not.toContain("ghp_");
    expect(detail).not.toContain("opaque-secret");
    expect(redactRemoteUrl(remote)).toBe("https://***@github.com/o/r.git?access_token=…");
  });

  test("refuses a non-http URL and a stopped VM", async () => {
    const id = makeProject("gr3");
    await expect(setGitRemote(id, { remote: "git@github.com:o/r.git" })).rejects.toThrow(/http\(s\) URL/);
    writeFileSync(stopped(id), "");
    try {
      await expect(setGitRemote(id, { remote: "https://github.com/o/r.git" })).rejects.toThrow(/start the VM first/);
    } finally { rmSync(stopped(id), { force: true }); }
    expect(getProject(id)!.git_remote).toBeNull();
  });
});

describe("a remote set in the terminal", () => {
  test("is adopted once the workdir is a repository, and the project stops being empty", () => {
    const p = { git_remote: null, empty: 1, source_path: "" };
    expect(remoteAdoption(p, { workdirRepo: false, origin: "https://github.com/o/r.git" })).toBeNull();
    expect(remoteAdoption(p, { workdirRepo: true, origin: null })).toBeNull();
    expect(remoteAdoption(p, { workdirRepo: true, origin: "https://github.com/o/r.git" }))
      .toEqual({ git_remote: "https://github.com/o/r.git", empty: 0 });
  });

  test("follows a change or a removal, and an agreeing record is left alone", () => {
    const p = { git_remote: "https://github.com/o/r.git", empty: 0, source_path: "" };
    expect(remoteAdoption(p, { workdirRepo: true, origin: "https://github.com/o/r.git" })).toBeNull();
    expect(remoteAdoption(p, { workdirRepo: true, origin: "https://github.com/o/other.git" }))
      .toEqual({ git_remote: "https://github.com/o/other.git", empty: 0 });
    // no origin and no folder: nothing left to rebuild from
    expect(remoteAdoption(p, { workdirRepo: true, origin: null })).toEqual({ git_remote: null, empty: 1 });
    // a project created from a folder keeps its source either way
    expect(remoteAdoption({ ...p, source_path: "/tmp/x" }, { workdirRepo: true, origin: null }))
      .toEqual({ git_remote: null, empty: 0 });
  });
});

describe("what the page reads from the guest probe", () => {
  test("repositories cloned into a workdir that is not one itself", () => {
    expect(reposFromProbe({})).toEqual([]);
    expect(reposFromProbe({ git_repos: "app\tmain\thttps://github.com/o/app.git|libs/core\t\t" })).toEqual([
      { dir: "app", branch: "main", remote: "https://github.com/o/app.git" },
      { dir: "libs/core", branch: null, remote: null },
    ]);
    expect(reposFromProbe({ git_repos: "app\tmain\thttps://user:ghp_abcdefghijklmnopqrstuvwxyz@github.com/o/app.git?access_token=secret" })[0].remote)
      .toBe("https://***@github.com/o/app.git?access_token=…");
  });

  test("how a workdir was sourced", () => {
    expect(sourceKindOf({ source_path: "/tmp/x", git_remote: null, source_branch: null })).toBe("folder");
    expect(sourceKindOf({ source_path: "", git_remote: "https://github.com/o/r.git", source_branch: "main" })).toBe("clone");
    expect(sourceKindOf({ source_path: "", git_remote: "https://github.com/o/r.git", source_branch: null })).toBe("workdir");
    expect(sourceKindOf({ source_path: "", git_remote: null, source_branch: null })).toBe("empty");
  });
});
