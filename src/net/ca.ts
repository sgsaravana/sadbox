// Proxy CA + on-the-fly leaf certs for TLS interception (MITM).
//
// A single CA (persisted in the data dir) is trusted inside every project VM;
// per-host leaf certs are minted lazily and signed by it so the guest's TLS
// clients see a valid chain for whatever host they dial. All openssl calls are
// ASYNC (Bun.spawn) — a synchronous spawn would block Bun's single event loop
// and deadlock the proxy mid-handshake (learned the hard way in spikes).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import {
  config, caCertPath, caKeyPath, proxyLeafKeyPath, proxyLeafCsrPath,
} from "../config";

async function openssl(args: string[], input?: Uint8Array) {
  const p = Bun.spawn(["openssl", ...args], {
    stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited,
  ]);
  return { code, out, err };
}

let caPem = "";
let leafKeyPem = "";

// A certificate that becomes valid "now" is rejected by a client whose clock is
// even slightly behind this machine's — and a VM's clock can lag for a moment
// after boot, which made the first clone into a new VM fail now and then. So
// certificates are backdated a day. OpenSSL >= 3.4 can set the start date
// directly; older builds and LibreSSL (macOS's /usr/bin/openssl) cannot, and
// there a fresh certificate is instead held back until it is a few seconds old.
const BACKDATE_MS = 24 * 3600_000;
const SETTLE_MS = 5000;
let canBackdate: boolean | null = null;
async function backdateArgs(): Promise<string[]> {
  if (canBackdate === null) {
    const h = await openssl(["x509", "-help"]);
    canBackdate = (h.out + h.err).includes("-not_before");
  }
  if (!canBackdate) return [];
  // YYYYMMDDHHMMSSZ
  const d = new Date(Date.now() - BACKDATE_MS).toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
  return ["-not_before", d];
}

/** Generate the CA + a reusable leaf key/CSR once; load them into memory. */
export async function ensureCA(): Promise<void> {
  mkdirSync(config.dataDir, { recursive: true });
  const caCrt = caCertPath(), caKey = caKeyPath();
  const leafKey = proxyLeafKeyPath(), leafCsr = proxyLeafCsrPath();

  if (!existsSync(caCrt) || !existsSync(caKey)) {
    const r = await openssl([
      "req", "-x509", "-newkey", "rsa:2048", "-keyout", caKey, "-out", caCrt,
      ...(await backdateArgs()),
      "-days", "3650", "-nodes", "-subj", "/CN=sadbox proxy CA/O=sadbox",
      "-addext", "basicConstraints=critical,CA:TRUE",
      "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    ]);
    if (r.code !== 0) throw new Error(`CA generation failed: ${r.err.trim()}`);
  }
  if (!existsSync(leafKey)) {
    const r = await openssl(["genrsa", "-out", leafKey, "2048"]);
    if (r.code !== 0) throw new Error(`leaf key gen failed: ${r.err.trim()}`);
  }
  if (!existsSync(leafCsr)) {
    const r = await openssl(["req", "-new", "-key", leafKey, "-out", leafCsr, "-subj", "/CN=sadbox-leaf"]);
    if (r.code !== 0) throw new Error(`leaf CSR gen failed: ${r.err.trim()}`);
  }
  caPem = readFileSync(caCrt, "utf8");
  leafKeyPem = readFileSync(leafKey, "utf8");
}

export function caCertPem(): string { return caPem; }
export function leafKey(): string { return leafKeyPem; }
export function caReady(): boolean { return caPem !== "" && leafKeyPem !== ""; }

// host -> chain PEM (leaf cert + CA), minted once and cached. Entries are
// capped: a VM that visits a thousand hosts must not leave a thousand
// listeners/certs behind (Q-10).
interface Minted { cert: string; readyAt: number } // readyAt: a cert that could
// not be backdated is not valid for a straggling guest clock until then
const certCache = new Map<string, Promise<Minted>>();
const MAX_CERTS = 256;
// unique serials (seeded off the clock) so parallel mints never collide on a
// shared .srl file — avoids -CAcreateserial races.
let serialSeq = Date.now();

export function certForHost(host: string): Promise<string> {
  return certificateForHost(host).then((m) => m.cert);
}

export function certificateForHost(host: string): Promise<Minted> {
  let pr = certCache.get(host);
  if (pr) return pr;
  pr = mintCert(host).catch((e) => { certCache.delete(host); throw e; });
  certCache.set(host, pr);
  if (certCache.size > MAX_CERTS) {
    const oldest = certCache.keys().next().value;
    if (oldest) certCache.delete(oldest);
  }
  return pr;
}

/** Mint a certificate for `host` ahead of time, so the first request to it does
 *  not wait for openssl. Never throws; never runs under test. */
export function premintHost(host: string): void {
  if (process.env.NODE_ENV === "test") return;
  if (!host || host === "*" || host.includes("*")) return;
  void certForHost(host).catch(() => {});
}

/** A leaf from an earlier run is reusable if this CA signed it and it is not
 *  about to expire — no fresh mint, and no settle wait after a restart. */
async function reusable(crtFile: string): Promise<boolean> {
  if (!existsSync(crtFile)) return false;
  const check = await openssl(["x509", "-checkend", "86400", "-noout", "-in", crtFile]);
  if (check.code !== 0) return false;
  const verify = await openssl(["verify", "-CAfile", caCertPath(), crtFile]);
  return verify.code === 0;
}

async function mintCert(host: string): Promise<Minted> {
  const safe = host.replace(/[^a-zA-Z0-9._-]/g, "_");
  const extFile = join(config.dataDir, `.leaf-${safe}.cnf`);
  const crtFile = join(config.dataDir, `.leaf-${safe}.crt`);
  if (await reusable(crtFile)) return { cert: readFileSync(crtFile, "utf8") + caPem, readyAt: 0 };
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  writeFileSync(extFile,
    `subjectAltName=${isIp ? "IP" : "DNS"}:${host}\n` +
    `basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  const backdate = await backdateArgs();
  const r = await openssl([
    "x509", "-req", "-in", proxyLeafCsrPath(), "-CA", caCertPath(), "-CAkey", caKeyPath(),
    ...backdate,
    "-set_serial", String(serialSeq++), "-days", "825", "-extfile", extFile, "-out", crtFile,
  ]);
  if (r.code !== 0) throw new Error(`cert mint failed for ${host}: ${r.err.trim()}`);
  // Cannot backdate (LibreSSL): a VM whose clock lags would reject the cert as
  // not yet valid, so the caller holds the connection until it has aged a bit,
  // rather than sleeping here and delaying every parallel request too.
  return { cert: readFileSync(crtFile, "utf8") + caPem, readyAt: backdate.length ? 0 : Date.now() + SETTLE_MS };
}
