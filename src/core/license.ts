// @ts-nocheck — `with { type: "text" }` resolves to the file's contents at
// runtime, and `bun build --compile` embeds them in the single binary (the
// same idea as the `with { type: "file" }` imports in src/assets.ts).
// There is one copy of the licence: the LICENSE file at the repository root.
import licenseText from "../../LICENSE" with { type: "text" };

/** The MITNC-1.0 licence, as shipped in LICENSE. */
export const LICENSE = licenseText.trimEnd();

// Follows SADBOX_REPO (as `sadbox update` does), so a fork's footer points at
// the fork.
const REPO = process.env.SADBOX_REPO || "sgsaravana/sadbox";

/** What `sadbox license` prints after the licence text. */
export const LICENSE_FOOTER = `sadbox is provided "as is", without warranty or liability — see the
"Disclaimer and liability" section of the README:
https://github.com/${REPO}#disclaimer-and-liability

Third-party software keeps its own licence — see THIRD_PARTY_NOTICES.md:
https://github.com/${REPO}/blob/main/THIRD_PARTY_NOTICES.md`;
