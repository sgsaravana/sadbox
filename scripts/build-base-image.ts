// Rebuild the base image from the embedded recipe (Dockerfile + agent source),
// with the build output on this terminal. `sadbox setup` does the same after
// its prerequisites; this is the direct development path.
import { buildBaseImage } from "../src/core/baseimage";

await buildBaseImage({ inherit: true });
