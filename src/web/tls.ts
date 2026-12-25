import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { expandPath } from "../config/load";
import type { WebCertificate } from "../daemon/protocol";
import type { WebListenerConfig } from "../config/schema";
import { bitString, der, oid, sequence, time } from "./der";
import { canonicalIP, ipBytes } from "./ip";

export const DAY = 86_400_000;

export function selfSigned(key: KeyObject, names: string[], now: number): string {
  const algorithm = sequence(oid("2a8648ce3d040302")); // ecdsa-with-SHA256
  const subject = sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from("kmalu")))));
  const sans = sequence(...names.map((name) => isIP(name) ? der(0x87, ipBytes(name)) : der(0x82, Buffer.from(name))));
  const extensions = sequence(
    sequence(oid("551d11"), der(0x04, sans)), // subjectAltName
    sequence(oid("551d13"), der(0x04, sequence())), // basicConstraints: CA false
    sequence(oid("551d25"), der(0x04, sequence(oid("2b06010505070301")))), // serverAuth
  );
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) || 1;
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // v3
    der(0x02, serial),
    algorithm,
    subject,
    sequence(time(now - 60_000), time(now + 397 * DAY)),
    subject,
    createPublicKey(key).export({ type: "spki", format: "der" }),
    der(0xa3, extensions),
  );
  const cert = sequence(body, algorithm, bitString(sign("sha256", body, key)));
  return `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
}

export function needsRenewal(cert: X509Certificate, names: string[], now: number): boolean {
  if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) - now < 30 * DAY) return true;
  return !matchesNames(cert, names);
}

export function matchesNames(cert: X509Certificate, names: string[]) {
  return cert.subjectAltName?.split(",").length === names.length &&
    names.every((name) => isIP(name) ? cert.checkIP(name) : cert.checkHost(name, { subject: "never", wildcards: false }));
}

export function certificateInfo(cert: X509Certificate, source: WebCertificate["source"], error?: string): WebCertificate {
  const names = (cert.subjectAltName ?? "").split(", ").map((entry) => {
    const value = entry.replace(/^(DNS|IP Address):/, "");
    return canonicalIP(value) ?? value;
  });
  return { source, names, fingerprint: cert.fingerprint256, daysLeft: Math.floor((Date.parse(cert.validTo) - Date.now()) / DAY), error };
}

export function certificateNotes(info: WebCertificate) {
  return [
    `web: TLS ${info.source}, ${info.daysLeft} days left, names: ${info.names.join(", ")}`,
    `web: TLS SHA-256 fingerprint: ${info.fingerprint}`,
    ...(info.error ? [`web: last renewal error: ${info.error}`] : []),
  ];
}

export type TlsPair = ReturnType<typeof readPair>;

export function readPair(cert: string, key: string) {
  const x509 = new X509Certificate(cert);
  if (!x509.checkPrivateKey(createPrivateKey(key))) throw new Error("TLS certificate and key do not match");
  return { tls: { cert, key }, x509 };
}

function customPair(dir: string, web: WebListenerConfig) {
  const read = (file: string) => readFileSync(expandPath(file, resolve(dir, "..")), "utf8");
  return readPair(read(web.tls_cert!), read(web.tls_key!));
}

export function loadKey(keyFile: string, create: boolean) {
  if (create && !existsSync(keyFile)) {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    writeFileSync(keyFile, privateKey, { mode: 0o600, flag: "wx" });
  }
  const stat = statSync(keyFile);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error(`${keyFile} must be a regular file with mode 0600`);
  return readFileSync(keyFile, "utf8");
}

export function atomicWrite(file: string, data: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

/** Read the configured pair or maintain the workspace's self-signed certificate at daemon start. */
export function webTLS(dir: string, web: WebListenerConfig, names: string[], log: (line: string) => void, now = Date.now()) {
  if (web.tls_cert || web.tls_key) return customPair(dir, web);
  const keyFile = join(dir, "web.key");
  const certFile = join(dir, "web.crt");
  const key = loadKey(keyFile, true);
  const signingKey = createPrivateKey(key);
  if (existsSync(certFile)) {
    const pem = readFileSync(certFile, "utf8");
    try {
      const pair = readPair(pem, key);
      if (!needsRenewal(pair.x509, names, now) && pair.x509.verify(pair.x509.publicKey)) return pair;
    } catch {
      // Replace a damaged certificate or one left over from a different key.
    }
  }
  const cert = selfSigned(signingKey, names, now);
  const pair = readPair(cert, key);
  atomicWrite(certFile, cert);
  log("kmalu web: wrote a new self-signed TLS certificate to .kmalu/web.crt");
  return pair;
}

/** Read only. The first daemon start creates the key and certificate. */
export function localCertificate(dir: string, web: WebListenerConfig) {
  if (web.tls_cert) return customPair(dir, web).x509;
  const keyFile = join(dir, "web.key");
  const certFile = join(dir, "web.crt");
  if (!existsSync(certFile)) {
    if (existsSync(keyFile)) createPrivateKey(loadKey(keyFile, false));
    return;
  }
  return readPair(readFileSync(certFile, "utf8"), loadKey(keyFile, false)).x509;
}
