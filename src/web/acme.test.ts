import { expect, test } from "bun:test";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcmeConfig } from "../config/schema";
import { issueCertificate, type AcmeOptions } from "./acme";
import { cloudflare, dnsProvider, waitForTxt, type Request } from "./dns";
import { Renewal, tlsNotes } from "./renew";
import { DAY, selfSigned } from "./tls";

const tmp = () => mkdtempSync(join(tmpdir(), "kacme-"));
const config: AcmeConfig = {
  names: ["*.lan.example.com", "demo.example.com"], email: "ops@example.com",
  provider: "exec", hook: process.execPath, staging: true,
};

const key = () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey;
};
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
const decode = (value: string) => JSON.parse(Buffer.from(value, "base64url").toString());

/** Read one DER element and its remaining siblings for the CSR signature check. */
function element(bytes: Buffer) {
  let index = 2;
  let length = bytes[1]!;
  if (length >= 128) {
    const n = length - 128;
    length = bytes.readUIntBE(2, n);
    index += n;
  }
  return { body: bytes.subarray(index, index + length), raw: bytes.subarray(0, index + length), rest: bytes.subarray(index + length) };
}

function fakeAcme() {
  const account = key();
  const serverKey = key();
  const accountPublic = createPublicKey(account);
  const { crv, kty, x, y } = accountPublic.export({ format: "jwk" });
  const expected = hash("challenge." + hash(JSON.stringify({ crv, kty, x, y })));
  const dns: string[] = [];
  let nonce = 0;
  let challenged = false;
  let finalized = false;
  let validated = false;
  const request: Request = async (url, init) => {
    if (url === "https://acme-staging-v02.api.letsencrypt.org/directory") {
      return Response.json({ newNonce: "nonce", newAccount: "account", newOrder: "new" });
    }
    const headers = { "Replay-Nonce": String(++nonce) };
    if (url === "nonce") {
      expect(init?.method).toBe("HEAD");
      return new Response(null, { headers });
    }
    expect(init?.method).toBe("POST");
    const jws = JSON.parse(String(init?.body));
    const signingInput = Buffer.from(jws.protected + "." + jws.payload);
    expect(verify("sha256", signingInput, { key: accountPublic, dsaEncoding: "ieee-p1363" }, Buffer.from(jws.signature, "base64url"))).toBe(true);
    const h = decode(jws.protected);
    expect(h).toMatchObject({ alg: "ES256", url, nonce: String(nonce - 1) });
    if (url === "account") {
      expect(h.jwk).toEqual({ crv, kty, x, y });
      expect(h.kid).toBeUndefined();
      expect(decode(jws.payload)).toEqual({ termsOfServiceAgreed: true, contact: ["mailto:ops@example.com"] });
      return Response.json({}, { headers: { ...headers, Location: "account/1" } });
    }
    expect(h.kid).toBe("account/1");
    expect(h.jwk).toBeUndefined();
    if (url === "new") {
      if (nonce === 3) return Response.json({ type: "urn:ietf:params:acme:error:badNonce" }, { status: 400, headers });
      expect(decode(jws.payload).identifiers).toEqual(config.names.map((value) => ({ type: "dns", value })));
      return Response.json({ status: "pending", authorizations: ["cached", "auth"], finalize: "finalize" },
        { headers: { ...headers, Location: "order" } });
    }
    if (url === "challenge") {
      expect(decode(jws.payload)).toEqual({});
      expect(dns).toEqual(["set", "visible"]);
      challenged = true;
      return Response.json({}, { headers });
    }
    if (url === "finalize") {
      expect(dns.at(-1)).toBe("unset");
      const csr = element(Buffer.from(decode(jws.payload).csr, "base64url"));
      const body = element(csr.body);
      const signature = element(element(body.rest).rest).body.subarray(1);
      expect(verify("sha256", body.raw, createPublicKey(serverKey), signature)).toBe(true);
      for (const name of config.names) expect(body.raw.includes(name)).toBe(true);
      expect(body.raw.includes(createPublicKey(serverKey).export({ type: "spki", format: "der" }))).toBe(true);
      finalized = true;
      return Response.json({}, { headers });
    }
    expect(jws.payload).toBe("");
    if (url === "cached") return Response.json({ status: "valid" }, { headers });
    if (url === "auth") {
      if (challenged) {
        const status = validated ? "valid" : "pending";
        validated = true;
        return Response.json({ status }, { headers });
      }
      return Response.json({ identifier: { value: "lan.example.com" }, status: "pending",
        challenges: [{ type: "http-01" }, { type: "dns-01", url: "challenge", token: "challenge" }] }, { headers });
    }
    if (url === "order") return Response.json({ status: finalized ? "valid" : "ready", certificate: "download" }, { headers });
    expect(url).toBe("download");
    return new Response("PEM chain", { headers });
  };
  const options: AcmeOptions = {
    config, account, key: serverKey, signal: new AbortController().signal, request, sleep: async () => {},
    present: async (fqdn, value) => {
      expect(fqdn).toBe("_acme-challenge.lan.example.com");
      expect(value).toBe(expected);
      dns.push("set");
      return async () => { dns.push("unset"); };
    },
    wait: async (fqdn, value) => {
      expect(fqdn).toBe("_acme-challenge.lan.example.com");
      expect(value).toBe(expected);
      dns.push("visible");
    },
  };
  return { options, dns };
}

test("ACME signs each POST, retries badNonce, completes DNS-01 and signs the CSR with the server key", async () => {
  const { options, dns } = fakeAcme();
  expect(await issueCertificate(options)).toBe("PEM chain");
  expect(dns).toEqual(["set", "visible", "unset"]);
});

test("failed validation cleans up the TXT record", async () => {
  const { options, dns } = fakeAcme();
  options.wait = async () => { throw new Error("not visible"); };
  await expect(issueCertificate(options)).rejects.toThrow("not visible");
  expect(dns).toEqual(["set", "unset"]);
});

test("TXT propagation queries each authoritative server directly and joins split TXT strings", async () => {
  const questions: string[] = [];
  const resolver = () => {
    let servers: string[] = [];
    return {
      async resolveNs(domain: string) {
        questions.push(domain);
        if (domain === "example.com") return ["ns1.example.com", "ns2.example.com"];
        throw Object.assign(new Error(), { code: "ENODATA" });
      },
      resolve4: async (name: string) => [name.startsWith("ns1") ? "192.0.2.1" : "192.0.2.2"],
      resolve6: async () => [],
      setServers(ips: string[]) { servers = ips; },
      async resolveTxt(domain: string) {
        questions.push(servers.join(",") + " " + domain);
        return [["unrelated"], ["pro", "of"]];
      },
    };
  };
  const fqdn = "_acme-challenge.lan.example.com";
  await waitForTxt(fqdn, "proof", new AbortController().signal, resolver);
  expect(questions).toEqual([fqdn, "lan.example.com", "example.com", "192.0.2.1 " + fqdn, "192.0.2.2 " + fqdn]);
});

test("Cloudflare walks up to the zone and deletes only the created TXT record", async () => {
  const calls: string[] = [];
  const fqdn = "_acme-challenge.lan.example.com";
  const present = cloudflare("test-value", async (url, init) => {
    const path = url.replace("https://api.cloudflare.com/client/v4", "");
    calls.push(init!.method + " " + path);
    expect(new Headers(init!.headers).get("authorization")).toBe("Bearer test-value");
    if (init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toMatchObject({ type: "TXT", name: fqdn, content: "proof" });
    }
    const result = path.includes("?") ? (path.endsWith("=example.com") ? [{ id: "zone" }] : []) : { id: "record" };
    return Response.json({ success: true, result });
  });
  const remove = await present(fqdn, "proof");
  await remove();
  expect(calls).toEqual(["GET /zones?name=lan.example.com", "GET /zones?name=example.com",
    "POST /zones/zone/dns_records", "DELETE /zones/zone/dns_records/record"]);
});

test("Cloudflare errors never include provider output and token_file needs mode 0600", async () => {
  const request = async () => { throw new Error("test-value"); };
  await expect(cloudflare("test-value", request)("_acme-challenge.example.com", "txt")).rejects.toThrow(/^Cloudflare GET failed$/);
  const root = tmp();
  const cf: AcmeConfig = { provider: "cloudflare", names: config.names, token_file: "test-file" };
  writeFileSync(join(root, "test-file"), "test-value", { mode: 0o644 });
  expect(() => dnsProvider(cf, root)).toThrow("0600");
});

test("renewal saves separate keys, reuses the certificate and persists errors and backoff across restarts", async () => {
  const dir = tmp();
  const logs: string[] = [];
  const now = Date.now();
  let calls = 0;
  const renew = () => new Renewal(dir, config, (line) => logs.push(line), async ({ key }) => {
    calls++;
    if (calls > 1) throw new Error("DNS unavailable");
    return selfSigned(key, config.names, now);
  });
  const issued = await renew().check(now);
  expect(issued?.x509.fingerprint256).toBe(renew().saved()?.x509.fingerprint256);
  for (const file of ["account.pem", "key.pem"]) expect(statSync(join(dir, "acme", file)).mode & 0o777).toBe(0o600);
  expect(renew().saved()?.x509.checkHost("demo.example.com")).toBeTruthy();
  expect(new Renewal(dir, { ...config, staging: false }, () => {}).saved()).toBeUndefined();
  expect(tlsNotes(dir, { acme: config }, []).join(" ")).toContain("TLS acme");
  await renew().check(now + 366 * DAY);
  expect(calls).toBe(1);
  const due = now + 368 * DAY;
  await renew().check(due);
  expect(renew().error).toBe("DNS unavailable");
  await renew().check(due + DAY / 4);
  expect(calls).toBe(2);
  await renew().check(due + DAY / 2);
  expect(calls).toBe(3);
  expect(renew().saved(due)).toBeDefined();
});

test("changed ACME settings end the backoff of a failed order", async () => {
  const dir = tmp();
  const logs: string[] = [];
  let calls = 0;
  const failing = async () => {
    calls++;
    throw new Error("token file missing");
  };
  const now = Date.now();
  await new Renewal(dir, config, () => {}, failing).check(now);
  await new Renewal(dir, config, () => {}, failing).check(now + 60_000);
  expect(calls).toBe(1); // same settings: still waiting
  const fixed = { ...config, email: "ops2@example.com" };
  const again = new Renewal(dir, fixed, (line) => logs.push(line), failing);
  expect(again.error).toBeUndefined();
  await again.check(now + 120_000);
  expect(calls).toBe(2);
  expect(logs.join(" ")).toContain("settings changed");
  await new Renewal(dir, fixed, () => {}, failing).check(now + 180_000);
  expect(calls).toBe(2); // the new failure waits again
});

test("an order stopped with the daemon is not a failure: no error and no backoff", async () => {
  const dir = tmp();
  const logs: string[] = [];
  let calls = 0;
  const renewal = new Renewal(dir, config, (line) => logs.push(line), async ({ signal }) => {
    calls++;
    return new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(new Error("The operation was aborted."))));
  });
  const running = renewal.check(Date.now());
  await Bun.sleep(10);
  renewal.stop();
  await running;
  const again = new Renewal(dir, config, () => {}, async () => {
    calls++;
    throw new Error("DNS unavailable");
  });
  expect(again.error).toBeUndefined();
  await again.check(Date.now());
  expect(calls).toBe(2);
  expect(logs.join(" ")).toContain("stopped with the daemon");
});

test("TXT propagation asks with a new resolver each try, so a cached \"not found\" does not hide the record", async () => {
  let tries = 0;
  const resolver = () => {
    let cached: string[][] | undefined; // like the runtime resolver: the first answer sticks
    return {
      async resolveNs(domain: string) {
        if (domain === "example.com") return ["ns1.example.com"];
        throw Object.assign(new Error(), { code: "ENODATA" });
      },
      resolve4: async () => ["192.0.2.1"],
      resolve6: async () => [],
      setServers() {},
      async resolveTxt() {
        cached ??= ++tries === 1 ? [] : [["proof"]];
        return cached;
      },
    };
  };
  await waitForTxt("_acme-challenge.lan.example.com", "proof", new AbortController().signal, resolver);
  expect(tries).toBe(2);
});
