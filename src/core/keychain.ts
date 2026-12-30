// The macOS Keychain stores the master key (KEK) in the user's login keychain
// through the system `security` CLI. The CLI is trusted by the item it creates,
// so later supervisor runs can read it without prompting.
import { spawnSync } from "node:child_process";

function securityArg(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("macOS Keychain arguments must not contain newlines");
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

function runSecurity(args: string[], bin = "security", input?: string) {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 15_000, input });
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error("macOS Keychain is unavailable (`security` not found) — set SADBOX_KEYCHAIN=0 to use a data-dir keyfile");
    }
    throw new Error(`macOS Keychain command failed: ${r.error.message}`);
  }
  return {
    status: r.status ?? 1,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
  };
}

/** The stored password for (service, account), or null when the item is absent. */
export function keychainGet(service: string, account: string, bin = "security"): string | null {
  const r = runSecurity(["find-generic-password", "-a", account, "-s", service, "-w"], bin);
  if (r.status === 0) return r.stdout.trim();
  if (r.status === 44 || /could not be found/i.test(r.stderr)) return null;
  throw new Error(`macOS Keychain lookup failed for ${service}/${account}: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`);
}

/** Store (or replace) the password for (service, account). The command is fed
 *  through `security -i` so the secret never appears in the process argv. */
export function keychainSet(service: string, account: string, value: string, bin = "security"): void {
  const command = [
    "add-generic-password",
    "-U",
    "-a", securityArg(account),
    "-s", securityArg(service),
    "-w", securityArg(value),
  ].join(" ") + "\n";
  const r = runSecurity(["-i"], bin, command);
  if (r.status !== 0) {
    throw new Error(`macOS Keychain update failed for ${service}/${account}: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`);
  }
}
