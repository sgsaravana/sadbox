import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { keychainAccountFor, loadMasterKey } from "./masterkey";

const dir = mkdtempSync(join(tmpdir(), "sadbox-masterkey-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fakeKeychain() {
  const items = new Map<string, string>();
  return {
    items,
    binding: {
      service: "test-service",
      account: "test-account",
      get: (service: string, account: string) => items.get(`${service}/${account}`) ?? null,
      set: (service: string, account: string, value: string) => { items.set(`${service}/${account}`, value); },
    },
  };
}

describe("master key sources", () => {
  test("file fallback creates a 0600 key and reuses it", () => {
    const file = join(dir, "file-fallback", "master.key");
    const first = loadMasterKey({ filePath: file });
    expect(readFileSync(file).equals(first)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadMasterKey({ filePath: file }).equals(first)).toBe(true);
  });

  test("keychain generates a key without creating a keyfile", () => {
    const file = join(dir, "keychain-new", "master.key");
    const kc = fakeKeychain();
    const first = loadMasterKey({ filePath: file, keychain: kc.binding });
    expect(first.length).toBe(32);
    expect(existsSync(file)).toBe(false);
    expect(kc.items.get("test-service/test-account")).toBe(first.toString("base64"));
    expect(loadMasterKey({ filePath: file, keychain: kc.binding })).toEqual(first);
  });

  test("legacy keyfile is imported into Keychain and removed", () => {
    const file = join(dir, "keychain-migrate", "master.key");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, randomBytes(32));
    const legacy = readFileSync(file);
    const kc = fakeKeychain();
    expect(loadMasterKey({ filePath: file, keychain: kc.binding })).toEqual(legacy);
    expect(kc.items.get("test-service/test-account")).toBe(legacy.toString("base64"));
    expect(existsSync(file)).toBe(false);
  });

  test("a Keychain key wins over a legacy file", () => {
    const file = join(dir, "keychain-wins", "master.key");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, randomBytes(32));
    const kc = fakeKeychain();
    const stored = randomBytes(32);
    kc.items.set("test-service/test-account", stored.toString("base64"));
    expect(loadMasterKey({ filePath: file, keychain: kc.binding })).toEqual(stored);
  });

  test("environment and file env override Keychain and the data-dir file", () => {
    const file = join(dir, "precedence", "master.key");
    const envFile = join(dir, "precedence", "env.key");
    mkdirSync(dirname(file), { recursive: true });
    const kc = fakeKeychain();
    const envKey = randomBytes(32);
    const fileKey = randomBytes(32);
    kc.items.set("test-service/test-account", randomBytes(32).toString("base64"));
    writeFileSync(envFile, fileKey.toString("base64"));

    expect(loadMasterKey({ envKey: envKey.toString("base64"), envFile, filePath: file, keychain: kc.binding }).equals(envKey)).toBe(true);
    expect(loadMasterKey({ envFile, filePath: file, keychain: kc.binding }).equals(fileKey)).toBe(true);
  });

  test("an explicit key source refuses to silently replace a different keyfile", () => {
    const file = join(dir, "mismatch", "master.key");
    const secret = join(dir, "mismatch", "secret.key");
    mkdirSync(dirname(file), { recursive: true });
    const legacy = randomBytes(32);
    const other = randomBytes(32);
    writeFileSync(file, legacy);
    writeFileSync(secret, other.toString("base64"));

    expect(() => loadMasterKey({ envKey: other.toString("base64"), filePath: file }))
      .toThrow(/does not match the existing data-dir master key/);
    expect(() => loadMasterKey({ envFile: secret, filePath: file }))
      .toThrow(/does not match the existing data-dir master key/);
    expect(loadMasterKey({ envKey: legacy.toString("base64"), filePath: file }).equals(legacy)).toBe(true);
  });

  test("keychain accounts are scoped to non-default data dirs", () => {
    const home = join(dir, "home");
    expect(keychainAccountFor(join(home, ".sadbox"), join(home, ".sadbox"))).toBe("master-key");
    expect(keychainAccountFor(join(home, ".sadbox-beta"), join(home, ".sadbox"))).toMatch(/^master-key:[0-9a-f]{12}$/);
  });
});
