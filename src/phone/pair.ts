// Phone pairing (docs/phone.md, contract section 3): one-time codes from `kmalu pair`, and the two HTTPS steps
// `POST /phone/pair/start` and `POST /phone/pair/finish` on the LAN web listener.
//
// A code is 8 Crockford base32 characters, valid 10 minutes, for one pairing. 5 wrong codes kill it. One client
// address may send only 3 wrong codes in 10 minutes, so one page on the LAN cannot kill the code; all addresses
// together may send 12. `start` uses the code up and returns WebAuthn creation options; `finish` checks the new
// passkey and saves it with the phone's first device key. Neither step ever runs for a request that came through the
// relay pipe (`viaPipe`).
import { createHash, createPublicKey, randomBytes, randomInt } from "node:crypto";
import { verifyRegistrationResponse } from "@simplewebauthn/server";
import { decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import type { PhoneConfig } from "../config/schema";
import { newDeviceId, type Devices } from "./devices";

export const CODE_TTL_MS = 10 * 60_000;
export const MAX_WRONG = 5;
/** Wrong codes one client address may send in WRONG_WINDOW_MS. Then it is refused, and its tries no longer count. */
export const MAX_WRONG_PER_ADDRESS = 3;
/** Wrong codes from all addresses together in WRONG_WINDOW_MS. Then every start is refused until the window ends. */
export const MAX_WRONG_TOTAL = 12;
export const WRONG_WINDOW_MS = CODE_TTL_MS;
/** WebAuthn `timeout` in the creation options. */
export const PAIR_TIMEOUT_MS = 300_000;
/** A started pairing lives a bit longer than the WebAuthn timeout. */
const PAIRING_TTL_MS = PAIR_TIMEOUT_MS + 60_000;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Names of passkeys and devices: what `kmalu devices revoke <name>` takes. */
export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

/** Error codes of the pairing endpoints (contract section 3). */
export type PairError = "bad_code" | "code_used" | "expired" | "bad_credential" | "bad_origin";

/** One HTTP answer: the web server turns it into JSON. */
export interface PairReply {
  status: number;
  body: unknown;
}

/**
 * What the web server knows about one pairing request. `viaPipe`: the request came through the relay pipe (the
 * session worker feeds pipe traffic in through its own path and sets it). Pairing refuses those: LAN only.
 */
export interface PairContext {
  viaPipe: boolean;
  /** The Host header the phone used (already checked by the web server), e.g. `kmalu.lan.example.com:3860`. */
  host: string;
  /** b64u SHA-256 of the TLS leaf certificate's SPKI. */
  certPin: string;
  /** The client address, for the limit of wrong codes per address. */
  address?: string;
}

interface Code {
  code: string;
  /** Set by `kmalu pair --name`: it wins over the name the phone sends. */
  name?: string;
  /** The name used when the phone sends none (or one in use). */
  fallback: string;
  expires: number;
  wrong: number;
}

interface Pending {
  id: string;
  challenge: string;
  name: string;
  expires: number;
}

/** A new code: 8 Crockford base32 characters. */
export function newCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += CROCKFORD[randomInt(32)];
  return s;
}

/** `ABCD-EFGH`. */
export const showCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** What a person typed, as a code: upper case, no dashes or spaces, O → 0, I and L → 1 (Crockford decoding). */
export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

/** The QR payload (a typing shortcut only, never trust). */
export function pairUrl(host: string, code: string, name: string): string {
  // Host names, addresses, ports and names need no escaping; anything else is escaped.
  const q = (v: string) => (/^[A-Za-z0-9._:[\]-]+$/.test(v) ? v : encodeURIComponent(v));
  return `kmalu-remote://pair?host=${q(host)}&code=${q(code)}&name=${q(name)}`;
}

/** b64u SHA-256 of a certificate's SPKI (the `certPin` the phone keeps). */
export function spkiPin(spkiDer: Uint8Array): string {
  return createHash("sha256").update(spkiDer).digest("base64url");
}

export interface PairingOptions {
  config: PhoneConfig;
  devices: Devices;
  /** The workspace name (WebAuthn user name, `workspace` in the finish answer). */
  workspace: string;
  /** The relay pipe id, when the pipe is on (the session worker sets it). Default: none. */
  pipeId?: () => string | null;
  /** After a phone is added: the daemon sends the `notice` to views. */
  added?: (name: string) => void;
  now?: () => number;
}

export class Pairing {
  private code?: Code;
  /** Codes that were used or killed: a second try says `code_used`, not `bad_code`. */
  private spent = new Map<string, number>();
  private pending = new Map<string, Pending>();
  private verifying = 0;

  get busy() {
    const now = this.now;
    return this.verifying > 0 || (this.code?.expires ?? 0) > now || [...this.pending.values()].some(p => p.expires > now);
  }

  /** Wrong codes per client address, and from all of them ("*"), each in its own window. */
  private wrong = new Map<string, { count: number; until: number }>();

  constructor(private opts: PairingOptions) {}

  private get now() {
    return (this.opts.now ?? Date.now)();
  }

  /** `kmalu pair`: a new code. It replaces any code not used yet. Throws on a bad or taken name. */
  newCode(name?: string): { code: string; name: string; expires: string } {
    if (name !== undefined) {
      if (!NAME.test(name)) throw new Error("a name has 1 to 32 letters, digits, dots, dashes or underscores, and starts with a letter or digit");
      if (this.opts.devices.hasName(name)) throw new Error(`a phone named '${name}' is paired already. Revoke it first (kmalu devices revoke ${name}) or pick another name`);
    }
    this.prune();
    if (this.code) this.spent.set(this.code.code, this.code.expires);
    const code = newCode();
    const fallback = name ?? this.freeName();
    this.code = { code, name, fallback, expires: this.now + CODE_TTL_MS, wrong: 0 };
    return { code, name: fallback, expires: new Date(this.code.expires).toISOString() };
  }

  /** `POST /phone/pair/start` `{ code, name }`. */
  async start(body: unknown, ctx: PairContext): Promise<PairReply> {
    if (ctx.viaPipe) return err(403, "bad_origin");
    if (!isObject(body) || typeof body.code !== "string") return err(400, "bad_code");
    this.prune();
    const address = `ip:${ctx.address ?? ""}`;
    // A limited address (or all of them) is refused before its code is looked at, and does not count against the code.
    if (this.limited(address, MAX_WRONG_PER_ADDRESS) || this.limited("*", MAX_WRONG_TOTAL)) return err(403, "bad_code");
    const typed = normalizeCode(body.code);
    const code = this.code;
    if (!code || typed !== code.code) {
      if (this.spent.has(typed)) return err(403, "code_used");
      this.countWrong(address);
      this.countWrong("*");
      if (code && ++code.wrong >= MAX_WRONG) this.kill();
      return err(403, "bad_code");
    }
    if (code.expires <= this.now) {
      this.kill();
      return err(403, "expired");
    }
    this.kill(); // one code, one pairing
    const asked = typeof body.name === "string" && NAME.test(body.name) && !this.opts.devices.hasName(body.name) ? body.name : undefined;
    const name = code.name ?? asked ?? code.fallback;
    const p: Pending = { id: randomBytes(16).toString("base64url"), challenge: randomBytes(32).toString("base64url"), name, expires: this.now + PAIRING_TTL_MS };
    this.pending.set(p.id, p);
    const { config, devices, workspace } = this.opts;
    const options = {
      challenge: p.challenge,
      rp: { id: config.rp_id!, name: "kmalu" },
      user: { id: devices.userId, name: workspace, displayName: `kmalu ${workspace}` },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      timeout: PAIR_TIMEOUT_MS,
      excludeCredentials: devices.list().passkeys.map((k) => ({ type: "public-key", id: k.id })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
    };
    return { status: 200, body: { pairing: p.id, options } };
  }

  /** `POST /phone/pair/finish` `{ pairing, credential, device: { name, publicKey } }`. */
  async finish(body: unknown, ctx: PairContext): Promise<PairReply> {
    if (ctx.viaPipe) return err(403, "bad_origin");
    if (!isObject(body) || typeof body.pairing !== "string") return err(400, "bad_credential");
    this.prune();
    const p = this.pending.get(body.pairing);
    if (!p) return err(403, this.spent.has(`pairing:${body.pairing}`) ? "code_used" : "expired");
    // A pairing is tried once: a failed finish needs a new code.
    this.pending.delete(p.id);
    this.spent.set(`pairing:${p.id}`, p.expires);
    if (p.expires <= this.now) return err(403, "expired");
    const { credential, device } = body;
    if (!isObject(credential) || !isObject(device) || typeof device.publicKey !== "string") return err(400, "bad_credential");
    const devicePub = deviceKey(device.publicKey);
    if (!devicePub) return err(400, "bad_credential");

    const { config, devices, workspace } = this.opts;
    // Origin first, apart from the rest: the app needs to tell "wrong app build" from "bad passkey".
    const client = clientData(credential);
    if (!client) return err(400, "bad_credential");
    if (client.type !== "webauthn.create" || client.challenge !== p.challenge) return err(400, "bad_credential");
    if (!config.app_origins.includes(client.origin)) return err(403, "bad_origin");

    let info;
    this.verifying++;
    try {
      const r = await verifyRegistrationResponse({
        response: credential as unknown as Parameters<typeof verifyRegistrationResponse>[0]["response"],
        expectedChallenge: p.challenge,
        expectedOrigin: config.app_origins,
        expectedRPID: config.rp_id!,
        expectedType: "webauthn.create",
        requireUserPresence: true,
        requireUserVerification: true,
        supportedAlgorithmIDs: [-7],
      });
      if (!r.verified) return err(400, "bad_credential");
      info = r.registrationInfo;
    } catch {
      return err(400, "bad_credential");
    } finally {
      this.verifying--;
    }
    const spki = coseToSpki(info.credential.publicKey);
    if (!spki || devices.passkey(info.credential.id)) return err(400, "bad_credential");

    const now = new Date(this.now).toISOString();
    const expires = new Date(this.now + config.device_days * 86_400_000).toISOString();
    const deviceId = newDeviceId();
    devices.addPasskey(
      { id: info.credential.id, name: p.name, publicKey: spki, alg: -7, signCount: info.credential.counter, created: now, lastUsed: null },
      { id: deviceId, name: p.name, passkeyId: info.credential.id, publicKey: devicePub, created: now, lastUsed: null, expires },
    );
    this.opts.added?.(p.name);
    return { status: 200, body: { workspace, host: ctx.host, certPin: ctx.certPin, pipe: this.opts.pipeId?.() ?? null, deviceId, expires } };
  }

  /** The first free `phone<N>`. */
  private freeName(): string {
    for (let i = 1; ; i++) if (!this.opts.devices.hasName(`phone${i}`)) return `phone${i}`;
  }

  private limited(key: string, max: number): boolean {
    const w = this.wrong.get(key);
    return !!w && w.until > this.now && w.count >= max;
  }

  private countWrong(key: string) {
    const w = this.wrong.get(key);
    if (w && w.until > this.now) w.count++;
    else this.wrong.set(key, { count: 1, until: this.now + WRONG_WINDOW_MS });
  }

  private kill() {
    if (!this.code) return;
    this.spent.set(this.code.code, this.code.expires);
    this.code = undefined;
  }

  private prune() {
    const now = this.now;
    for (const [k, until] of this.spent) if (until + CODE_TTL_MS <= now) this.spent.delete(k);
    for (const [k, p] of this.pending) if (p.expires <= now) this.pending.delete(k);
    for (const [k, w] of this.wrong) if (w.until <= now) this.wrong.delete(k);
  }
}

function err(status: number, error: PairError): PairReply {
  return { status, body: { error } };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function clientData(credential: Record<string, unknown>): { type?: unknown; challenge?: unknown; origin: string } | null {
  const response = credential.response;
  if (!isObject(response) || typeof response.clientDataJSON !== "string") return null;
  try {
    const c = JSON.parse(Buffer.from(response.clientDataJSON, "base64url").toString("utf8")) as Record<string, unknown>;
    return isObject(c) && typeof c.origin === "string" ? (c as { origin: string }) : null;
  } catch {
    return null;
  }
}

/** A device key from the phone: SPKI DER b64u, EC P-256 or P-384. The normalized b64u, or null. */
export function deviceKey(b64u: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(b64u) || b64u.length > 400) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(b64u, "base64url"), format: "der", type: "spki" });
    const curve = key.asymmetricKeyDetails?.namedCurve;
    if (key.asymmetricKeyType !== "ec" || (curve !== "prime256v1" && curve !== "secp384r1")) return null;
    return key.export({ type: "spki", format: "der" }).toString("base64url");
  } catch {
    return null;
  }
}

/** A COSE EC2 P-256 public key as SPKI DER b64u (the form devices.json keeps), or null. */
export function coseToSpki(cose: Uint8Array): string | null {
  try {
    const m = decodeCredentialPublicKey(new Uint8Array(cose)) as unknown as Map<number, unknown>;
    const x = m.get(-2);
    const y = m.get(-3);
    if (m.get(1) !== 2 || m.get(3) !== -7 || m.get(-1) !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array)) return null;
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: Buffer.from(x).toString("base64url"), y: Buffer.from(y).toString("base64url") }, format: "jwk" });
    return key.export({ type: "spki", format: "der" }).toString("base64url");
  } catch {
    return null;
  }
}
