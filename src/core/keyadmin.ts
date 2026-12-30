// Status / migration / export helpers behind `sadbox key`.
// Keep the plaintext key out of output; commands and doctor show a short
// fingerprint so two key sources can be compared without exposing the KEK.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseMasterKey, type KeychainBinding } from "./masterkey";

export interface KeyAdminContext {
  envKey?: string;
  envFile?: string;
  filePath: string;
  /** Present when Keychain lookup/store is available (macOS). */
  keychain?: KeychainBinding;
  /** Whether the configured key source is Keychain (SADBOX_KEYCHAIN). */
  keychainEnabled: boolean;
}

interface KeyArtifact {
  present: boolean;
  key: Buffer | null;
  error: string | null;
}

export type MasterKeySource = "env" | "env-file" | "keychain" | "file" | "none";

export interface MasterKeyStatus {
  configuredSource: MasterKeySource;
  source: MasterKeySource;
  envFile: string | null;
  keychainAvailable: boolean;
  keychainEnabled: boolean;
  service: string | null;
  account: string | null;
  keychainPresent: boolean;
  keychainError: string | null;
  sourceError: string | null;
  keyfilePath: string;
  keyfilePresent: boolean;
  keyfileError: string | null;
  keyfilePendingMigration: boolean;
  fingerprint: string | null;
  keychainMatchesKeyfile: boolean | null;
  explicitMatchesKeyfile: boolean | null;
}

export interface MasterKeyMigration {
  action: "imported" | "created" | "ready" | "cleaned";
  fingerprint: string;
  legacyRemoved: boolean;
}

export interface MasterKeyExport {
  action: "exported" | "already";
  path: string;
  fingerprint: string;
}

export function keyFingerprint(key: Buffer): string {
  return `sha256:${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function readKeyFile(path: string): KeyArtifact {
  if (!existsSync(path)) return { present: false, key: null, error: null };
  try {
    return { present: true, key: parseMasterKey(readFileSync(path), `master key at ${path}`), error: null };
  } catch (e) {
    return { present: true, key: null, error: message(e) };
  }
}

function readKeychain(binding: KeychainBinding): KeyArtifact {
  try {
    const stored = binding.get(binding.service, binding.account);
    if (stored === null) return { present: false, key: null, error: null };
    return {
      present: true,
      key: parseMasterKey(stored, `macOS Keychain item ${binding.service}/${binding.account}`),
      error: null,
    };
  } catch (e) {
    return { present: false, key: null, error: message(e) };
  }
}

function parseExplicit(input: string, label: string): KeyArtifact {
  try {
    return { present: true, key: parseMasterKey(input, label), error: null };
  } catch (e) {
    return { present: true, key: null, error: message(e) };
  }
}

function readEnvFile(path: string): KeyArtifact {
  if (!existsSync(path)) {
    return { present: false, key: null, error: `SADBOX_MASTER_KEY_FILE does not exist (${path})` };
  }
  try {
    return { present: true, key: parseMasterKey(readFileSync(path), `SADBOX_MASTER_KEY_FILE (${path})`), error: null };
  } catch (e) {
    return { present: true, key: null, error: message(e) };
  }
}

export function inspectMasterKey(ctx: KeyAdminContext): MasterKeyStatus {
  const binding = ctx.keychain;
  const keychain = binding ? readKeychain(binding) : { present: false, key: null, error: null };
  const keyfile = readKeyFile(ctx.filePath);

  let configuredSource: MasterKeySource;
  let source: MasterKeySource;
  let explicit: KeyArtifact | null = null;
  if (ctx.envKey) {
    configuredSource = "env";
    source = "env";
    explicit = parseExplicit(ctx.envKey, "SADBOX_MASTER_KEY");
  } else if (ctx.envFile) {
    configuredSource = "env-file";
    source = "env-file";
    explicit = readEnvFile(ctx.envFile);
  } else if (ctx.keychainEnabled && binding) {
    configuredSource = "keychain";
    source = "keychain";
  } else {
    configuredSource = "file";
    source = keyfile.present ? "file" : "none";
  }

  let fingerprint: string | null = null;
  let keyfilePendingMigration = false;
  if (configuredSource === "env" || configuredSource === "env-file") {
    if (explicit?.key) fingerprint = keyFingerprint(explicit.key);
  } else if (configuredSource === "keychain" && binding) {
    if (keychain.key) fingerprint = keyFingerprint(keychain.key);
    else if (!keychain.present && keychain.error === null && keyfile.key) {
      fingerprint = keyFingerprint(keyfile.key);
      keyfilePendingMigration = true;
    }
  } else if (keyfile.key) {
    fingerprint = keyFingerprint(keyfile.key);
  }

  const keychainMatchesKeyfile = keychain.key && keyfile.key ? keychain.key.equals(keyfile.key) : null;
  const explicitMatchesKeyfile = explicit?.key && keyfile.key ? explicit.key.equals(keyfile.key) : null;

  return {
    configuredSource,
    source,
    envFile: ctx.envFile ?? null,
    keychainAvailable: binding !== undefined,
    keychainEnabled: ctx.keychainEnabled,
    service: binding?.service ?? null,
    account: binding?.account ?? null,
    keychainPresent: keychain.present,
    keychainError: keychain.error,
    sourceError: explicit?.error ?? null,
    keyfilePath: ctx.filePath,
    keyfilePresent: keyfile.present,
    keyfileError: keyfile.error,
    keyfilePendingMigration,
    fingerprint,
    keychainMatchesKeyfile,
    explicitMatchesKeyfile,
  };
}

export function formatMasterKeyStatus(s: MasterKeyStatus): string {
  let source: string;
  if (s.source === "env") source = "SADBOX_MASTER_KEY";
  else if (s.source === "env-file") source = `SADBOX_MASTER_KEY_FILE (${s.envFile ?? "unset"})`;
  else if (s.source === "keychain") {
    source = "macOS Keychain";
    if (s.keyfilePendingMigration) source += " (existing keyfile pending migration)";
  } else if (s.source === "file") source = `data-dir keyfile (${s.keyfilePath})`;
  else source = `not created yet (${s.keychainEnabled ? "macOS Keychain" : "data-dir keyfile"})`;

  const lines = [`source:        ${source}`];
  if (s.keychainAvailable) {
    const item = s.keychainError
      ? `error — ${s.keychainError}`
      : s.keychainPresent ? "present" : "missing";
    lines.push(`keychain:      ${s.service}/${s.account} — ${item}`);
  } else {
    lines.push("keychain:      not available on this platform");
  }
  const file = s.keyfileError ? `error — ${s.keyfileError}` : s.keyfilePresent ? "present" : "absent";
  lines.push(`keyfile:       ${s.keyfilePath} — ${file}`);
  lines.push(`fingerprint:   ${s.fingerprint ?? "unavailable"}`);
  if (s.sourceError) lines.push(`error:         ${s.sourceError}`);

  if (s.explicitMatchesKeyfile === false) {
    lines.push("warning:       the configured key source does not match the data-dir keyfile; `sadbox serve` will refuse to start");
  }
  if (s.keychainMatchesKeyfile === false) {
    lines.push("warning:       the Keychain item and keyfile hold different keys; do not delete either until you choose the right one");
  } else if (s.keychainMatchesKeyfile === true && s.source === "keychain" && s.keyfilePresent) {
    lines.push("note:          the legacy keyfile matches the Keychain item and can be removed");
  }
  if (s.keyfilePendingMigration) {
    lines.push("note:          the keyfile is imported into the Keychain on first use; run `sadbox key migrate` now");
  }
  if (!s.keychainEnabled && s.keychainAvailable && s.keychainPresent && s.source !== "env" && s.source !== "env-file") {
    lines.push("note:          a Keychain item exists, but SADBOX_KEYCHAIN=0 selects the data-dir keyfile; run `sadbox key export` to copy it out");
  }
  return lines.join("\n");
}

export function formatMasterKeyDoctorLine(s: MasterKeyStatus): string {
  if (s.keychainError || s.sourceError || s.keyfileError || s.explicitMatchesKeyfile === false || s.keychainMatchesKeyfile === false) {
    return "⚠ master key: one or more key sources have a problem — run `sadbox key status`";
  }
  if (s.keyfilePendingMigration) {
    return `· master key: keyfile will move to macOS Keychain on first use (${s.fingerprint ?? "unknown"})`;
  }
  if (s.source === "env") return `✓ master key: SADBOX_MASTER_KEY (${s.fingerprint ?? "unknown"})`;
  if (s.source === "env-file") return `✓ master key: SADBOX_MASTER_KEY_FILE (${s.fingerprint ?? "unknown"})`;
  if (s.source === "keychain") {
    if (s.keychainPresent) {
      return `✓ master key: macOS Keychain (${s.service}/${s.account}, ${s.fingerprint ?? "unknown"})`;
    }
    return `· master key: macOS Keychain (${s.service}/${s.account}) — not created until first use`;
  }
  if (!s.keychainEnabled && s.keychainAvailable && s.keychainPresent) {
    return "⚠ master key: SADBOX_KEYCHAIN=0 hides an existing Keychain item — run `sadbox key status`";
  }
  if (s.source === "file") return `✓ master key: data-dir keyfile (${s.fingerprint ?? "unknown"})`;
  return `· master key: data-dir keyfile ${s.keyfilePath} — not created until first use`;
}

export function migrateMasterKey(ctx: KeyAdminContext): MasterKeyMigration {
  if (ctx.envKey || ctx.envFile) {
    throw new Error("SADBOX_MASTER_KEY or SADBOX_MASTER_KEY_FILE is configured; unset it before migrating to the macOS Keychain");
  }
  if (!ctx.keychainEnabled) {
    throw new Error("the macOS Keychain is disabled for this install (SADBOX_KEYCHAIN=0); enable it before running `sadbox key migrate`");
  }
  const binding = ctx.keychain;
  if (!binding) throw new Error("the macOS Keychain is only available on macOS");

  const keychain = readKeychain(binding);
  if (keychain.error) throw new Error(`macOS Keychain lookup failed: ${keychain.error}`);
  const keyfile = readKeyFile(ctx.filePath);
  if (keyfile.error) throw new Error(`cannot read the existing data-dir master key: ${keyfile.error}`);

  let key: Buffer;
  if (keychain.key && keyfile.key) {
    if (!keychain.key.equals(keyfile.key)) {
      throw new Error(
        "the Keychain item and data-dir keyfile hold different keys; refusing to delete either — " +
        "choose the right key before migrating",
      );
    }
    rmSync(ctx.filePath);
    return { action: "cleaned", fingerprint: keyFingerprint(keychain.key), legacyRemoved: true };
  }
  if (keychain.key) {
    return { action: "ready", fingerprint: keyFingerprint(keychain.key), legacyRemoved: false };
  }
  if (keyfile.key) {
    key = keyfile.key;
  } else {
    key = randomBytes(32);
  }

  binding.set(binding.service, binding.account, key.toString("base64"));
  const readback = readKeychain(binding);
  if (readback.error || !readback.key || !readback.key.equals(key)) {
    throw new Error("Keychain write verification failed; the existing keyfile was not removed");
  }

  if (keyfile.present) {
    rmSync(ctx.filePath);
    return { action: "imported", fingerprint: keyFingerprint(key), legacyRemoved: true };
  }
  return { action: "created", fingerprint: keyFingerprint(key), legacyRemoved: false };
}

export function exportMasterKey(ctx: KeyAdminContext): MasterKeyExport {
  if (ctx.envKey || ctx.envFile) {
    throw new Error("SADBOX_MASTER_KEY or SADBOX_MASTER_KEY_FILE is configured; export only copies the macOS Keychain key to the data-dir keyfile");
  }
  const binding = ctx.keychain;
  if (!binding) throw new Error("the macOS Keychain is only available on macOS");

  const keychain = readKeychain(binding);
  if (keychain.error) throw new Error(`macOS Keychain lookup failed: ${keychain.error}`);
  if (!keychain.present || !keychain.key) {
    throw new Error(`no master key in macOS Keychain (${binding.service}/${binding.account})`);
  }

  const keyfile = readKeyFile(ctx.filePath);
  if (keyfile.error) throw new Error(`cannot verify the existing data-dir keyfile: ${keyfile.error}`);
  if (keyfile.key) {
    if (keyfile.key.equals(keychain.key)) {
      return { action: "already", path: ctx.filePath, fingerprint: keyFingerprint(keychain.key) };
    }
    throw new Error(
      `the data-dir keyfile at ${ctx.filePath} holds a different key; refusing to overwrite it`,
    );
  }

  const fp = keyFingerprint(keychain.key);
  let entryExists = false;
  try {
    lstatSync(ctx.filePath);
    entryExists = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (entryExists) {
    throw new Error(`refusing to overwrite non-regular or unreadable keyfile path ${ctx.filePath}`);
  }

  mkdirSync(dirname(ctx.filePath), { recursive: true, mode: 0o700 });
  const tmp = `${ctx.filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, keychain.key, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, ctx.filePath);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best effort cleanup
    }
    throw e;
  }
  const wrote = readKeyFile(ctx.filePath);
  if (!wrote.key || !wrote.key.equals(keychain.key)) {
    throw new Error(`keyfile write verification failed at ${ctx.filePath}`);
  }
  return { action: "exported", path: ctx.filePath, fingerprint: fp };
}
