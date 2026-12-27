// Whether the Linux data dir can clone VM disks with reflink. On btrfs/xfs
// `cp --reflink=always` makes a project disk instant; on ext4 it fails and
// cloneDisk falls back to a sparse full copy (~2 GB). `sadbox doctor` and
// `sadbox setup` surface the mode so a slow ext4 install has an actionable fix.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface ReflinkProbe {
  supported: boolean;
  reason?: string;
}

export function diskCloneLine(result: ReflinkProbe): string {
  if (result.supported) return "✓ VM disk clones: reflink (fast creates)";
  const why = result.reason ? ` (${result.reason})` : "";
  return `⚠ VM disk clones: full copy${why} — put SADBOX_DATA on btrfs or xfs for fast creates`;
}

/** Probe the filesystem that will hold the data dir using the same cp mode
 *  cloneDisk tries first. Non-Linux hosts use APFS clonefile and need no probe. */
export async function reflinkProbe(dir: string): Promise<ReflinkProbe> {
  if (process.platform !== "linux") return { supported: true };
  let target = dir;
  while (!existsSync(target) && dirname(target) !== target) target = dirname(target);
  if (!existsSync(target)) return { supported: false, reason: "data directory does not exist" };

  let work: string | undefined;
  try {
    work = mkdtempSync(join(target, ".sadbox-reflink-"));
    const src = join(work, "src");
    const dst = join(work, "dst");
    writeFileSync(src, Buffer.alloc(4096));
    const cp = Bun.spawn(["cp", "--reflink=always", "--sparse=always", src, dst], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const err = (await new Response(cp.stderr).text()).trim();
    const code = await cp.exited;
    if (code === 0) return { supported: true };
    return { supported: false, reason: err.split("\n").pop()?.trim() || `cp exited ${code}` };
  } catch (e) {
    return { supported: false, reason: (e as Error).message };
  } finally {
    if (work) rmSync(work, { recursive: true, force: true });
  }
}
