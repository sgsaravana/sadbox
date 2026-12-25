// Secret encryption at rest: AES-256-GCM with a data-dir keyfile.
// Research (docs/research/05) prescribes an envelope scheme with the KEK in
// the macOS Keychain / compose secret; this keyfile is the v0 stand-in — same
// call sites, swappable key source.
import { randomBytes, createCipheriv, createDecipheriv, createHmac, hkdfSync } from "crypto";
import { existsSync, writeFileSync, readFileSync, mkdirSync, chmodSync } from "fs";
import { dirname } from "path";
import { config, keyPath } from "./config";

let key: Buffer | null = null;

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

function masterKey(): Buffer {
  if (key) return key;
  if (config.masterKey) {
    key = parseMasterKey(config.masterKey, "SADBOX_MASTER_KEY");
    return key;
  }
  if (config.masterKeyFile) {
    key = parseMasterKey(readFileSync(config.masterKeyFile), `SADBOX_MASTER_KEY_FILE (${config.masterKeyFile})`);
    return key;
  }
  const p = keyPath();
  if (!existsSync(p)) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, randomBytes(32));
    chmodSync(p, 0o600);
  }
  key = readFileSync(p);
  if (key.length !== 32) throw new Error(`master key at ${p} is not 32 bytes`);
  return key;
}

export function encrypt(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}

export function decrypt(blob: string): string {
  const buf = Buffer.from(blob, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", masterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

let fpKey: Buffer | null = null;

/** A stable, non-reversible id for a value (a credential carried in a URL), so
 *  the request log can correlate it without storing it. Keyed from the data-dir
 *  master key by HKDF: the same value gives the same id on this install and no
 *  id anywhere else. Never use this as a password hash. */
export function fingerprint(value: string): string {
  if (!fpKey) fpKey = Buffer.from(hkdfSync("sha256", masterKey(), Buffer.alloc(0), Buffer.from("sadbox-url-fp"), 32));
  return createHmac("sha256", fpKey).update(value).digest("hex").slice(0, 12);
}
