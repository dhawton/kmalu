import { expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../config";
import { makeConfig } from "../testing/config";
import { der, time } from "./der";
import { allowedClients, canonicalIP } from "./ip";
import { acceptsHost, webNames } from "./listen";
import { tlsNotes } from "./renew";
import { DAY, needsRenewal, webTLS } from "./tls";

const tmp = () => mkdtempSync(join(tmpdir(), "kweb-"));
const config = (web: object) => makeConfig({ providers: ["openai"], web: { listen: "[::]:0", allow: ["fd00::/8"], ...web } });

test("single addresses, non-byte prefixes, mapped IPv4 and loopback", () => {
  const match = allowedClients(["192.168.1.128/25", "10.0.0.5", "fd00::/8", "2001:db8::1", "::ffff:10.1.2.0/120"]);
  for (const address of ["192.168.1.128", "192.168.1.255", "::ffff:192.168.1.129", "::ffff:a00:5", "10.1.2.3",
    "fdff::", "2001:0db8:0::1", "127.0.0.2", "::1", "::ffff:127.0.0.1"]) expect(match(address)).toBe(true);
  for (const address of ["192.168.1.127", "192.168.2.0", "10.0.0.6", "fe00::1", "2001:db8::2", "localhost", ""]) {
    expect(match(address)).toBe(false);
  }
  expect(allowedClients(["::/0"])("::ffff:10.0.0.1")).toBe(false);
  expect(allowedClients(["0.0.0.0/0"])("fd00::1")).toBe(false);
  expect(canonicalIP("::ffff:0:0:1")).toBe("::ffff:0:0:1");
  expect(allowedClients(["2001:db8::/65"])("2001:db8:0:0:8000::")).toBe(false);
});

test("LAN config validates networks, PEM pairs, DNS names and provider choices", () => {
  for (const allow of [[], ["bad"], ["10.1.1.1/33"], ["::/129"], ["::1/"], ["0.0.0.0/-1"], ["::1%en0"]]) {
    expect(() => config({ allow })).toThrow(ConfigError);
  }
  const own = { tls_key: "key.pem", tls_cert: "cert.pem" };
  const exec = { provider: "exec", hook: "./hook", names: ["*.lan.example.com"] };
  const cf = { provider: "cloudflare", names: ["lan.example.com"] };
  for (const invalid of [{ tls_key: "a" }, { tls_cert: "a" }, { ...own, acme: exec }, { acme: cf },
    { acme: { ...cf, token_env: "TOKEN", token_file: "file" } }, { acme: { ...exec, token_env: "TOKEN" } },
    { acme: { ...exec, names: [] } }, { acme: { ...exec, names: ["bad.*.example.com"] } }]) {
    expect(() => config(invalid)).toThrow(ConfigError);
  }
  config(own);
  config({ acme: exec });
  config({ acme: { ...cf, token_env: "TOKEN" } });
});

test("names on specific binds and wildcard hosts", () => {
  const name = "dev.lan.example.com";
  const names = webNames("2001:db8::5", [name]);
  expect(names.primary).toBe(name);
  expect(names.sans).toContain("2001:db8::5");
  expect(acceptsHost(names.hosts, "[2001:db8::5]:3860", 3860, true)).toBe(true);
  expect(acceptsHost(names.hosts, name, 443, true)).toBe(true);
  const wildcard = webNames("::", ["*.lan.example.com"]);
  expect(wildcard.primary).toBe("kmalu.lan.example.com");
  expect(acceptsHost(wildcard.hosts, name + ":3860", 3860, true)).toBe(true);
  for (const other of ["a.b.lan.example.com", "lan.example.com", "-bad.lan.example.com", "a.lan.example.com.evil"]) {
    expect(acceptsHost(wildcard.hosts, other + ":3860", 3860, true)).toBe(false);
  }
});

test("DER uses minimal lengths and the correct year encoding", () => {
  for (const [size, hex] of [[0, "0400"], [127, "047f"], [128, "048180"], [256, "04820100"]] as const) {
    expect(der(4, Buffer.alloc(size)).toString("hex")).toStartWith(hex);
  }
  expect(time(Date.UTC(2049, 0, 1)).subarray(2).toString()).toBe("490101000000Z");
  expect(time(Date.UTC(2050, 0, 1)).subarray(2).toString()).toBe("20500101000000Z");
});

test("self-signed certificate verifies, keeps its key, renews on changed names and below 30 days", () => {
  const dir = tmp();
  const names = ["localhost", "box", "box.local", "127.0.0.1", "::1", "fd00::20"];
  const logs: string[] = [];
  const now = Date.UTC(2026, 0, 1);
  const issue = (at: number, sans = names) => webTLS(dir, {}, sans, (l) => logs.push(l), at).x509;
  issue(now);
  const keyFile = join(dir, "web.key");
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  const cert = new X509Certificate(readFileSync(join(dir, "web.crt")));
  const key = createPrivateKey(readFileSync(keyFile));
  expect(cert.verify(createPublicKey(key))).toBe(true);
  expect(cert.ca).toBe(false);
  expect(cert.fingerprint256).toBe(createHash("sha256").update(cert.raw).digest("hex").toUpperCase().match(/../g)!.join(":"));
  expect(cert.checkIP("fd00::20")).toBeTruthy();
  expect(cert.checkIP("::1")).toBeTruthy();
  expect(cert.checkHost("box.local")).toBeTruthy();
  expect(Date.parse(cert.validFrom)).toBeLessThanOrEqual(now);
  expect(Date.parse(cert.validTo)).toBe(now + 397 * DAY);
  expect(issue(now + 367 * DAY, [...names].reverse()).fingerprint256).toBe(cert.fingerprint256);
  expect(logs).toHaveLength(1);
  expect(needsRenewal(cert, names.slice(1), now)).toBe(true);
  const renewed = issue(now + 368 * DAY);
  expect(renewed.fingerprint256).not.toBe(cert.fingerprint256);
  const changed = issue(now + 369 * DAY, [...names.slice(0, -1), "fd00::21"]);
  expect(changed.fingerprint256).not.toBe(renewed.fingerprint256);
  expect(changed.verify(createPublicKey(key))).toBe(true);
  expect(logs).toHaveLength(3);
});

test("own PEM paths are workspace relative and check diagnoses missing or mismatched files", () => {
  const root = tmp();
  const dir = join(root, ".kmalu");
  mkdirSync(dir);
  const own = { tls_cert: "web.crt", tls_key: "web.key" };
  expect(tlsNotes(dir, own, []).join(" ")).toContain("cannot load");
  const pair = webTLS(root, {}, ["demo.example.com"], () => {});
  expect(webTLS(dir, own, [], () => {}).x509.fingerprint256).toBe(pair.x509.fingerprint256);
  expect(tlsNotes(dir, own, []).join(" ")).toContain("TLS own");
  writeFileSync(join(root, "web.crt"), webTLS(tmp(), {}, ["other.example.com"], () => {}).tls.cert);
  expect(tlsNotes(dir, own, []).join(" ")).toContain("do not match");
});
