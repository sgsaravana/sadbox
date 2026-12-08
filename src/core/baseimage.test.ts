import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { ensureBaseImage, recipeHash } from "./baseimage";
import { getSettings, updateSettings } from "./settings";
import { __resetImageCacheForTest } from "../driver/container";

const builds = () => {
  const log = process.env.SADBOX_TEST_BUILDS_LOG!;
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
};

describe("ensureBaseImage", () => {
  test("builds a missing or outdated image, stamped with the recipe, and leaves a current one alone", async () => {
    __resetImageCacheForTest();
    const notes: string[] = [];
    writeFileSync(process.env.SADBOX_TEST_IMAGE_RECIPE!, "an-older-recipe");
    const before = builds();
    await ensureBaseImage((m) => notes.push(m));
    expect(builds()).toBe(before + 1);
    expect(notes.join()).toMatch(/out of date/);
    expect(readFileSync(process.env.SADBOX_TEST_IMAGE_RECIPE!, "utf8")).toBe(await recipeHash());

    await ensureBaseImage((m) => notes.push(m));
    expect(builds()).toBe(before + 1);
    expect(notes.length).toBe(1);
  });

  test("callers at the same time share one build", async () => {
    __resetImageCacheForTest(); // the label is cached for a minute in production
    writeFileSync(process.env.SADBOX_TEST_IMAGE_RECIPE!, "stale");
    const before = builds();
    await Promise.all([ensureBaseImage(), ensureBaseImage(), ensureBaseImage()]);
    expect(builds()).toBe(before + 1);
  });

  test("a version pin changes the recipe, so the next create rebuilds", async () => {
    __resetImageCacheForTest();
    const settings = getSettings();
    const before = await recipeHash();
    updateSettings({ baseTools: { ...settings.baseTools, bun: "1.4.5" } });
    const pinned = await recipeHash();
    expect(pinned).not.toBe(before);
    updateSettings({ baseTools: settings.baseTools });
    expect(await recipeHash()).toBe(before);
  });

  test("SADBOX_SKIP_IMAGE_BUILD=1 never builds, and refuses a missing or stale disk", async () => {
    __resetImageCacheForTest();
    process.env.SADBOX_SKIP_IMAGE_BUILD = "1";
    try {
      const before = builds();

      // the artifact this binary expects: accepted silently
      writeFileSync(process.env.SADBOX_TEST_IMAGE_RECIPE!, await recipeHash());
      const notes: string[] = [];
      await ensureBaseImage((m) => notes.push(m));
      expect(builds()).toBe(before);
      expect(notes.length).toBe(0);

      // an artifact from another version: an error, not a rebuild
      writeFileSync(process.env.SADBOX_TEST_IMAGE_RECIPE!, "another-release");
      __resetImageCacheForTest();
      await expect(ensureBaseImage()).rejects.toThrow(/different recipe/);
      expect(builds()).toBe(before);

      // no artifact at all: say so instead of reaching for Docker
      rmSync(process.env.SADBOX_TEST_IMAGE_RECIPE!, { force: true });
      __resetImageCacheForTest();
      await expect(ensureBaseImage()).rejects.toThrow(/missing/);
      expect(builds()).toBe(before);
    } finally {
      delete process.env.SADBOX_SKIP_IMAGE_BUILD;
    }
  });
});
