// A-03: create() asks for an image's recipe label several times (the base
// image, then each fallback name), and `container image inspect` is a CLI round
// trip. It is cached for a minute, and a build in this process drops the entry.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerDriver as driver } from "./container";

const recipeFile = process.env.SADBOX_TEST_IMAGE_RECIPE!;
const IMAGE = "sadbox-recipe-cache-test";
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

describe("the container image store", () => {
  test("caches the recipe label and forgets it on a build", async () => {
    writeFileSync(recipeFile, "recipe-1");
    expect(await driver.images.recipe(IMAGE)).toBe("recipe-1");

    // the stub's `image inspect` reads this file; within the TTL the answer
    // comes from the cache, so the change is not seen
    writeFileSync(recipeFile, "recipe-2");
    expect(await driver.images.recipe(IMAGE)).toBe("recipe-1");

    const ctx = mkdtempSync(join(tmpdir(), "sadbox-recipe-"));
    dirs.push(ctx);
    await driver.images.build(ctx, IMAGE, "recipe-3");
    expect(await driver.images.recipe(IMAGE)).toBe("recipe-3");
  });
});
