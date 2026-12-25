// RFC 8555, only the DNS-01 flow. The account signs JWS requests. A separate key signs the CSR.
import { createHash, createPublicKey, sign, type KeyObject } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AcmeConfig } from "../config/schema";
import { bitString, der, oid, sequence } from "./der";
import { waitForTxt, type Present, type Request } from "./dns";

function csr(key: KeyObject, names: string[]) {
  const sans = sequence(...names.map((name) => der(0x82, Buffer.from(name))));
  const extensions = sequence(sequence(oid("551d11"), der(0x04, sans)));
  const request = sequence(
    der(0x02, Buffer.from([0])), sequence(), // v1, empty subject
    createPublicKey(key).export({ type: "spki", format: "der" }),
    der(0xa0, sequence(oid("2a864886f70d01090e"), der(0x31, extensions))), // extensionRequest
  );
  return sequence(request, sequence(oid("2a8648ce3d040302")), bitString(sign("sha256", request, key))).toString("base64url");
}

const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
const digest = (s: string) => createHash("sha256").update(s).digest("base64url");

interface Order {
  status: string;
  authorizations: string[];
  finalize: string;
  certificate?: string;
}
interface Authorization {
  identifier: { value: string };
  status: string;
  challenges: { type: string; url: string; token: string }[];
}

function header(response: Response, name: string) {
  const value = response.headers.get(name);
  if (!value) throw new Error(`ACME response missing ${name}`);
  return value;
}

export interface AcmeOptions {
  config: AcmeConfig;
  account: KeyObject;
  key: KeyObject;
  present: Present;
  signal: AbortSignal;
  request?: Request;
  wait?: typeof waitForTxt;
  sleep?: (ms: number) => Promise<void>;
}

export async function issueCertificate(options: AcmeOptions): Promise<string> {
  const { config, account, key, present, signal, request = fetch, wait = waitForTxt, sleep = (ms: number) => delay(ms, undefined, { signal }) } = options;
  const endpoint = config.staging ? "acme-staging-v02" : "acme-v02";
  const send = (url: string, init?: RequestInit) => request(url, {
    ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  const dir = await send(`https://${endpoint}.api.letsencrypt.org/directory`);
  if (!dir.ok) throw new Error(`ACME directory failed (HTTP ${dir.status})`);
  const directory = await dir.json() as { newNonce: string; newAccount: string; newOrder: string };
  const { crv, kty, x, y } = createPublicKey(account).export({ format: "jwk" });
  const jwk = { crv, kty, x, y }; // RFC 7638 lexicographic order
  const thumbprint = digest(JSON.stringify(jwk));
  let nonce: string | null = null;
  let kid: string | undefined;

  async function post(url: string, body?: object): Promise<Response> {
    for (let tries = 0; ; tries++) {
      nonce ??= header(await send(directory.newNonce, { method: "HEAD" }), "Replay-Nonce");
      const protectedHeader = encode({ alg: "ES256", nonce, url, ...(kid ? { kid } : { jwk }) });
      const payload = body ? encode(body) : ""; // POST-as-GET
      const signature = sign("sha256", Buffer.from(`${protectedHeader}.${payload}`), {
        key: account, dsaEncoding: "ieee-p1363",
      }).toString("base64url");
      const response = await send(url, {
        method: "POST", headers: { "Content-Type": "application/jose+json" },
        body: JSON.stringify({ protected: protectedHeader, payload, signature }),
      });
      nonce = response.headers.get("Replay-Nonce");
      if (response.ok) return response;
      const problem = await response.json().catch(() => null) as { type?: string } | null;
      const type = problem?.type?.split(":").pop();
      if (type === "badNonce" && tries === 0) continue;
      throw new Error(`ACME ${type || "request failed"} (HTTP ${response.status})`);
    }
  }

  async function poll(url: string, target: string) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const response = await post(url);
      const data = await response.json() as Order;
      if (data.status === target) return data;
      if (!["pending", "processing", "ready"].includes(data.status)) throw new Error(`ACME validation failed (${data.status})`);
      const retry = Number(response.headers.get("Retry-After"));
      await sleep(retry > 0 ? Math.min(retry, 30) * 1000 : 3000);
    }
    throw new Error(`ACME timed out waiting for ${target}`);
  }

  kid = header(await post(directory.newAccount, {
    termsOfServiceAgreed: true,
    ...(config.email ? { contact: [`mailto:${config.email}`] } : {}),
  }), "Location");
  const created = await post(directory.newOrder, { identifiers: config.names.map((value) => ({ type: "dns", value })) });
  const orderUrl = header(created, "Location");
  const order = await created.json() as Order;
  for (const url of order.authorizations) {
    const auth = await (await post(url)).json() as Authorization;
    if (auth.status === "valid") continue;
    const name = auth.identifier.value;
    if (!config.names.some((n) => n.replace(/^\*\./, "") === name)) throw new Error("ACME returned an unexpected name");
    const challenge = auth.challenges.find((c) => c.type === "dns-01");
    if (!challenge) throw new Error("ACME did not offer DNS-01");
    const fqdn = `_acme-challenge.${name}`;
    const value = digest(`${challenge.token}.${thumbprint}`);
    const remove = await present(fqdn, value);
    try {
      await wait(fqdn, value, signal);
      await post(challenge.url, {});
      await poll(url, "valid");
    } finally {
      await remove();
    }
  }
  if (order.status !== "ready") await poll(orderUrl, "ready");
  await post(order.finalize, { csr: csr(key, config.names) });
  const valid = await poll(orderUrl, "valid");
  if (!valid.certificate) throw new Error("ACME did not return a certificate URL");
  return (await post(valid.certificate)).text();
}
