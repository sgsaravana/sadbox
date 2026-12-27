// Master key (KEK) sources, in precedence order:
//   1. SADBOX_MASTER_KEY (explicit env/Secret)
//   2. SADBOX_MASTER_KEY_FILE (explicit file, e.g. a compose/Kubernetes secret)
//   3. macOS Keychain (default on a Mac) — imports a legacy data-dir keyfile
//      once and removes it, or generates a new key into Keychain
//   4. the data-dir master.key file (default on Linux, or SADBOX_KEYCHAIN=0)
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

/** Shared by the supervisor and `sadbox key`; changing it needs explicit migration. */
export const MASTER_KEYCHAIN_SERVICE = "dev.sadbox.supervisor";

/** Accept a raw 32-byte key, 32 bytes of UTF-8, 64 hex characters, or 32 bytes
 *  in base64. The env/file forms let Kubernetes keep the key in a Secret. */
export function parseMasterKey(input: string | Buffer, source = "master key"): Buffer {
  if (Buffer.isBuffer(input) && input.length === 32) return input;
  const trimmed = (Buffer.isBuffer(input) ? input.toString("utf8") : input).trim();
  let buf: Buffer;
  if (Buffer.byteLength(trimmed) === 32) buf = Buffer.from(trimmed, "utf8");
  else if (/^[0-9a-fA-F]{64}$/.test(trimmed)) buf = Buffer.from(trimmed, "hex");
  else if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 === 0) buf = Buffer.from(trimmed, "base64");
  else throw new Error(`${source} is not 32 bytes (use raw 32 bytes, 64 hex, or base64)`);
  if (buf.length !== 32) throw new Error(`${source} is not 32 bytes`);
  return buf;
}

export interface KeychainBinding {
  service: string;
  account: string;
  get(service: string, account: string): string | null;
  set(service: string, account: string, value: string): void;
}

export interface MasterKeyOptions {
  envKey?: string;
  envFile?: string;
  filePath: string;
  keychain?: KeychainBinding;
  log?: (message: string) => void;
}

/** Keychain accounts are scoped by data dir: the default ~/.sadbox uses the
 *  documented `master-key` account, while beta or custom data dirs get a short
 *  path hash so they never share a key by accident. */
export function keychainAccountFor(dataDir: string, defaultDataDir = join(homedir(), ".sadbox")): string {
  const dir = resolve(dataDir);
  if (dir === resolve(defaultDataDir)) return "master-key";
  return `master-key:${createHash("sha256").update(dir).digest("hex").slice(0, 12)}`;
}

function loadKeychainKey(opts: MasterKeyOptions, keychain: KeychainBinding): Buffer {
  const { service, account, get, set } = keychain;
  const stored = get(service, account);
  if (stored !== null) return parseMasterKey(stored, `macOS Keychain item ${service}/${account}`);

  const p = opts.filePath;
  if (existsSync(p)) {
    const legacy = parseMasterKey(readFileSync(p), `master key at ${p}`);
    set(service, account, legacy.toString("base64"));
    try {
      rmSync(p);
    } catch (e) {
      opts.log?.(`could not remove legacy master key ${p}: ${(e as Error).message}`);
    }
    return legacy;
  }

  const fresh = randomBytes(32);
  set(service, account, fresh.toString("base64"));
  return fresh;
}

/** An explicit key source must not silently replace a different data-dir
 *  keyfile: existing vault items and agent logins would become unreadable.
 *  This catches switching compose to a new secret without migrating
 *  /data/master.key first. */
function ensureKeyfileMatches(filePath: string, key: Buffer, source: string): Buffer {
  if (!existsSync(filePath)) return key;
  let existing: Buffer;
  try {
    existing = parseMasterKey(readFileSync(filePath), `master key at ${filePath}`);
  } catch {
    return key; // an invalid legacy file never encrypted usable data
  }
  if (!existing.equals(key)) {
    throw new Error(
      `${source} does not match the existing data-dir master key at ${filePath}; ` +
      `copy that key into the configured secret or remove the old keyfile before switching key sources`,
    );
  }
  return key;
}

export function loadMasterKey(opts: MasterKeyOptions): Buffer {
  if (opts.envKey) {
    return ensureKeyfileMatches(opts.filePath, parseMasterKey(opts.envKey, "SADBOX_MASTER_KEY"), "SADBOX_MASTER_KEY");
  }
  if (opts.envFile) {
    const key = parseMasterKey(readFileSync(opts.envFile), `SADBOX_MASTER_KEY_FILE (${opts.envFile})`);
    return ensureKeyfileMatches(opts.filePath, key, `SADBOX_MASTER_KEY_FILE (${opts.envFile})`);
  }
  if (opts.keychain) return loadKeychainKey(opts, opts.keychain);

  const p = opts.filePath;
  if (!existsSync(p)) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, randomBytes(32));
    chmodSync(p, 0o600);
  }
  return parseMasterKey(readFileSync(p), `master key at ${p}`);
}
