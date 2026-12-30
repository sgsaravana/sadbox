import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { loadMasterKey, type KeychainBinding } from "./masterkey";
import {
  exportMasterKey,
  formatMasterKeyDoctorLine,
  formatMasterKeyStatus,
  inspectMasterKey,
  keyFingerprint,
  migrateMasterKey,
  type KeyAdminContext,
} from "./keyadmin";

const dir = mkdtempSync(join(tmpdir(), "sadbox-keyadmin-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let caseNo = 0;
function caseDir(name: string): string {
  return join(dir, `${++caseNo}-${name}`);
}

function fakeKeychain(options: { failReadback?: boolean } = {}) {
  const items = new Map<string, string>();
  const binding: KeychainBinding = {
    service: "dev.sadbox.supervisor",
    account: "master-key",
    get: (service, account) => items.get(`${service}/${account}`) ?? null,
    set: (service, account, value) => {
      items.set(`${service}/${account}`, value);
      if (options.failReadback) items.delete(`${service}/${account}`);
    },
  };
  return { items, binding };
}

function fileWithKey(key: Buffer): string {
  const path = join(caseDir("keyfile"), "master.key");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, key);
  return path;
}

describe("sadbox key status", () => {
  test("reports a data-dir keyfile without creating anything", () => {
    const file = join(caseDir("missing"), "master.key");
    const ctx: KeyAdminContext = { filePath: file, keychainEnabled: false };
    const status = inspectMasterKey(ctx);
    expect(status.source).toBe("none");
    expect(status.fingerprint).toBeNull();
    expect(existsSync(file)).toBe(false);
    expect(formatMasterKeyDoctorLine(status)).toContain("not created until first use");
  });

  test("reports a keyfile pending Keychain migration and its fingerprint", () => {
    const key = randomBytes(32);
    const file = fileWithKey(key);
    const kc = fakeKeychain();
    const ctx: KeyAdminContext = { filePath: file, keychain: kc.binding, keychainEnabled: true };
    const status = inspectMasterKey(ctx);
    expect(status.source).toBe("keychain");
    expect(status.keychainPresent).toBe(false);
    expect(status.keyfilePendingMigration).toBe(true);
    expect(status.fingerprint).toBe(keyFingerprint(key));
    expect(formatMasterKeyStatus(status)).toContain("sadbox key migrate");
    expect(formatMasterKeyDoctorLine(status)).toContain("will move to macOS Keychain");
  });

  test("reports a mismatch between the Keychain item and the keyfile", () => {
    const file = fileWithKey(randomBytes(32));
    const kc = fakeKeychain();
    kc.items.set("dev.sadbox.supervisor/master-key", randomBytes(32).toString("base64"));
    const status = inspectMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: true });
    expect(status.keychainMatchesKeyfile).toBe(false);
    expect(formatMasterKeyStatus(status)).toContain("hold different keys");
    expect(formatMasterKeyDoctorLine(status)).toContain("sadbox key status");
  });

  test("reports an explicit source that differs from the keyfile", () => {
    const key = randomBytes(32);
    const other = randomBytes(32);
    const file = fileWithKey(key);
    const status = inspectMasterKey({
      envKey: other.toString("base64"),
      filePath: file,
      keychainEnabled: false,
    });
    expect(status.source).toBe("env");
    expect(status.fingerprint).toBe(keyFingerprint(other));
    expect(status.explicitMatchesKeyfile).toBe(false);
    expect(formatMasterKeyStatus(status)).toContain("sadbox serve` will refuse to start");
    expect(formatMasterKeyDoctorLine(status)).toContain("run `sadbox key status`");
  });

  test("surfaces an unreadable explicit key file", () => {
    const status = inspectMasterKey({
      envFile: join(caseDir("envfile"), "missing.key"),
      filePath: join(caseDir("envfile"), "master.key"),
      keychainEnabled: false,
    });
    expect(status.sourceError).toContain("does not exist");
    expect(formatMasterKeyStatus(status)).toContain("error:");
  });

  test("does not show the keyfile fingerprint when an explicit key is invalid", () => {
    const file = fileWithKey(randomBytes(32));
    const status = inspectMasterKey({ envKey: "not-a-valid-key", filePath: file, keychainEnabled: false });
    expect(status.source).toBe("env");
    expect(status.sourceError).toBeTruthy();
    expect(status.keyfilePresent).toBe(true);
    expect(status.fingerprint).toBeNull();
  });
});

describe("sadbox key migrate", () => {
  test("imports a legacy keyfile, verifies the write, and removes the file", () => {
    const key = randomBytes(32);
    const file = fileWithKey(key);
    const kc = fakeKeychain();
    const result = migrateMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: true });
    expect(result.action).toBe("imported");
    expect(result.legacyRemoved).toBe(true);
    expect(result.fingerprint).toBe(keyFingerprint(key));
    expect(kc.items.get("dev.sadbox.supervisor/master-key")).toBe(key.toString("base64"));
    expect(existsSync(file)).toBe(false);
    expect(loadMasterKey({
      filePath: file,
      keychain: { ...kc.binding, get: kc.binding.get, set: kc.binding.set },
    }).equals(key)).toBe(true);
  });

  test("removes a matching legacy keyfile when Keychain already has the key", () => {
    const key = randomBytes(32);
    const file = fileWithKey(key);
    const kc = fakeKeychain();
    kc.items.set("dev.sadbox.supervisor/master-key", key.toString("base64"));
    const result = migrateMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: true });
    expect(result.action).toBe("cleaned");
    expect(result.legacyRemoved).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  test("refuses when Keychain and keyfile hold different keys", () => {
    const key = randomBytes(32);
    const file = fileWithKey(key);
    const kc = fakeKeychain();
    kc.items.set("dev.sadbox.supervisor/master-key", randomBytes(32).toString("base64"));
    expect(() => migrateMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: true }))
      .toThrow(/hold different keys/);
    expect(readFileSync(file).equals(key)).toBe(true);
  });

  test("creates a key in Keychain when none exists yet", () => {
    const file = join(caseDir("fresh"), "master.key");
    const kc = fakeKeychain();
    const result = migrateMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: true });
    expect(result.action).toBe("created");
    expect(result.legacyRemoved).toBe(false);
    expect(existsSync(file)).toBe(false);
    const stored = kc.items.get("dev.sadbox.supervisor/master-key");
    expect(stored).toBeDefined();
    expect(keyFingerprint(Buffer.from(stored!, "base64"))).toBe(result.fingerprint);
  });

  test("keeps the keyfile when the Keychain readback does not match", () => {
    const key = randomBytes(32);
    const file = fileWithKey(key);
    const kc = fakeKeychain({ failReadback: true });
    expect(() => migrateMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: true }))
      .toThrow(/verification failed/);
    expect(readFileSync(file).equals(key)).toBe(true);
  });

  test("refuses when an explicit key source or SADBOX_KEYCHAIN=0 is active", () => {
    const kc = fakeKeychain();
    expect(() => migrateMasterKey({
      envKey: randomBytes(32).toString("base64"),
      filePath: join(caseDir("env"), "master.key"),
      keychain: kc.binding,
      keychainEnabled: true,
    })).toThrow(/unset it/);
    expect(() => migrateMasterKey({
      filePath: join(caseDir("disabled"), "master.key"),
      keychain: kc.binding,
      keychainEnabled: false,
    })).toThrow(/SADBOX_KEYCHAIN=0/);
    expect(() => migrateMasterKey({ filePath: join(caseDir("nokc"), "master.key"), keychainEnabled: true }))
      .toThrow(/only available on macOS/);
  });
});

describe("sadbox key export", () => {
  test("writes the Keychain key as a 0600 keyfile and is idempotent", () => {
    const key = randomBytes(32);
    const file = join(caseDir("export"), "master.key");
    const kc = fakeKeychain();
    kc.items.set("dev.sadbox.supervisor/master-key", key.toString("base64"));

    const result = exportMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: false });
    expect(result.action).toBe("exported");
    expect(result.fingerprint).toBe(keyFingerprint(key));
    expect(readFileSync(file).equals(key)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const again = exportMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: false });
    expect(again.action).toBe("already");
  });

  test("refuses to overwrite a different keyfile", () => {
    const existing = randomBytes(32);
    const file = fileWithKey(existing);
    const kc = fakeKeychain();
    kc.items.set("dev.sadbox.supervisor/master-key", randomBytes(32).toString("base64"));
    expect(() => exportMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: false }))
      .toThrow(/different key/);
    expect(readFileSync(file).equals(existing)).toBe(true);
  });

  test("fails when Keychain has no item or an explicit source is active", () => {
    const kc = fakeKeychain();
    const file = join(caseDir("export-none"), "master.key");
    expect(() => exportMasterKey({ filePath: file, keychain: kc.binding, keychainEnabled: false }))
      .toThrow(/no master key in macOS Keychain/);
    expect(() => exportMasterKey({
      envKey: randomBytes(32).toString("base64"),
      filePath: file,
      keychain: kc.binding,
      keychainEnabled: false,
    })).toThrow(/only copies the macOS Keychain key/);
  });
});
