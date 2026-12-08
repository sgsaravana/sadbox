// The base image every VM boots from, kept in step with its recipe
// (images/base, embedded in the binary). An image built here carries a hash of
// that recipe as a label; when the recipe has changed since — tools added to
// the Dockerfile, or a version pinned in Settings — the next create or rebuild
// builds the image again first, so the new VM has them.
import { createHash } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { config } from "../config";
import { baseImageFiles } from "../assets";
import { getDriver } from "../driver";
import { getSettings, type BaseToolPins } from "./settings";

/** The tool versions the next base-image build bakes in ("": latest at build
 *  time, or the Node.js LTS line). Configured under Settings → Base image. */
export function baseToolPins(): BaseToolPins {
  return getSettings().baseTools;
}

/** The Docker build args those pins become. Kept in one place: the Dockerfile
 *  and the updater that applies a pin to a running VM both read the same keys. */
export function baseToolBuildArgs(pins: BaseToolPins = baseToolPins()): Record<string, string> {
  return {
    BUN_VERSION: pins.bun,
    CLAUDE_VERSION: pins.claude,
    OMP_VERSION: pins.omp,
    OPENCODE_VERSION: pins.opencode,
    NODE_VERSION: pins.node,
    NVM_VERSION: pins.nvm,
  };
}

/** A short hash of the embedded Dockerfile, the files next to it and the
 *  version pins. The files are embedded in the binary, so their hash is
 *  computed once (A-03); the pins can change while this process runs. */
let cachedFilesHash: string | null = null;
async function filesHash(): Promise<string> {
  if (cachedFilesHash) return cachedFilesHash;
  const h = createHash("sha256");
  for (const name of Object.keys(baseImageFiles).sort()) {
    h.update(`${name}\0`);
    h.update(await Bun.file(baseImageFiles[name]).bytes());
    h.update("\0");
  }
  return (cachedFilesHash = h.digest("hex"));
}

export async function recipeHash(): Promise<string> {
  const h = createHash("sha256");
  h.update(await filesHash());
  h.update("\0");
  h.update(JSON.stringify(baseToolBuildArgs()));
  return h.digest("hex").slice(0, 16);
}

let building: Promise<void> | null = null;

/** Build the base image from the embedded recipe. `inherit` shows the build
 *  output on this terminal (sadbox setup); otherwise its tail is in the error.
 *  Two builds at once would race over the same tag, so callers share one. */
export function buildBaseImage(opts: { inherit?: boolean } = {}): Promise<void> {
  building ??= (async () => {
    const ctx = mkdtempSync(join(tmpdir(), "sadbox-img-"));
    try {
      for (const [name, embeddedPath] of Object.entries(baseImageFiles)) {
        await Bun.write(join(ctx, name), Bun.file(embeddedPath));
      }
      await getDriver().images.build(ctx, config.baseImage, await recipeHash(), {
        ...opts,
        args: baseToolBuildArgs(),
      });
    } finally {
      rmSync(ctx, { recursive: true, force: true });
    }
  })().finally(() => { building = null; });
  return building;
}

/** Build the base image if it is missing, was built from an older recipe, or
 *  has different version pins than the ones in Settings now. `note` hears
 *  about a build before it starts (it takes minutes). An image named by
 *  SADBOX_BASE_IMAGE is someone else's and is left alone.
 *
 *  SADBOX_SKIP_IMAGE_BUILD=1 is for a container that has no Docker daemon (a
 *  Kubernetes pod): the disk is a prebuilt artifact pulled into the data dir,
 *  and this only checks that it is there and from this binary's recipe. It
 *  never builds — a mismatch is an error, not a silent rebuild. */
export async function ensureBaseImage(note: (msg: string) => void = () => {}): Promise<void> {
  if (process.env.SADBOX_BASE_IMAGE) return;
  const have = await getDriver().images.recipe(config.baseImage);
  const want = await recipeHash();
  if (process.env.SADBOX_SKIP_IMAGE_BUILD === "1") {
    if (have === undefined) {
      throw new Error(`the prebuilt base disk for ${config.baseImage} is missing (SADBOX_SKIP_IMAGE_BUILD=1) — pull the disk artifact into the data dir`);
    }
    if (have !== want) {
      const from = have == null ? "does not name its recipe" : `is from a different recipe (${have.slice(0, 12)}…, want ${want.slice(0, 12)}…)`;
      throw new Error(`the prebuilt base disk for ${config.baseImage} ${from} — pull the artifact built for this version`);
    }
    return;
  }
  if (have === want) return;
  note(have === undefined ? `building the base image ${config.baseImage}` : `the base image ${config.baseImage} is out of date — rebuilding it`);
  await buildBaseImage();
}
