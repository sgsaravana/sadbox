// Fetch the pinned vfkit build into a folder, for CI: `sadbox setup` does this
// too, but it also builds the guest kernel with Docker and the macOS runners
// have none. The version and checksum come from the driver, so there is one
// place to bump them.
//
//   bun run scripts/fetch-vfkit.ts <bin dir>
//
// The file is stored where the driver looks for it: `vfkit-<version>`.
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VFKIT_SHA256, VFKIT_VERSION } from "../src/driver/vz/vmm";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: bun run scripts/fetch-vfkit.ts <bin dir>");
  process.exit(2);
}
const dest = join(dir, `vfkit-${VFKIT_VERSION}`);
if (existsSync(dest)) {
  console.log(`✓ vfkit ${VFKIT_VERSION} already at ${dest}`);
  process.exit(0);
}
const url = `https://github.com/crc-org/vfkit/releases/download/${VFKIT_VERSION}/vfkit`;
console.log(`→ ${url}`);
const res = await fetch(url, { redirect: "follow" });
if (!res.ok) {
  console.error(`download failed: HTTP ${res.status} ${res.statusText}`);
  process.exit(1);
}
const bytes = new Uint8Array(await res.arrayBuffer());
const got = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
if (got !== VFKIT_SHA256) {
  console.error(`sha256 mismatch for ${url}\nexpected ${VFKIT_SHA256}\ngot      ${got}`);
  process.exit(1);
}
mkdirSync(dir, { recursive: true });
const tmp = `${dest}.part`;
rmSync(tmp, { force: true });
writeFileSync(tmp, bytes);
chmodSync(tmp, 0o755);
renameSync(tmp, dest);
console.log(`✓ ${dest}`);
