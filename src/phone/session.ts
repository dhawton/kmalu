// The phone session: the handshake (H1, H2, H3) and the sealed frames after it (docs/phone.md, contract section 4).
//
// A session knows nothing about its transport. It gets bytes through `onBytes` and sends bytes through `send`, so
// the LAN WebSocket (`/phone`) and the relay pipe share it. Only node:crypto.
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign,
  verify,
  type ECDH,
  type KeyObject,
} from "node:crypto";
import type { RestartOffer } from "../daemon/protocol";
import { deviceKey, NAME } from "./pair";

export const L2 = "kmalu-remote/1 h2";
export const L3 = "kmalu-remote/1 h3";
export const LK = "kmalu-remote/1 keys";
export const LA = "kmalu-remote/1 approve";
export const LR = "kmalu-remote/1 restart";

/** Max plaintext of one sealed frame. */
export const MAX_PLAINTEXT = 1024 * 1024;
/** Max size of a frame on the wire: a sealed frame of MAX_PLAINTEXT plus its tag, with room to spare. */
export const MAX_WIRE_FRAME = MAX_PLAINTEXT + 64;
/** Max size of one handshake frame. */
const MAX_HANDSHAKE = 64 * 1024;
/** A session lives at most this long; then the daemon closes it and the app connects again. */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
/** How long the phone may take to finish the handshake (contract section 9). */
export const HANDSHAKE_TIMEOUT_MS = 10_000;
/** A passkey H3 (H1 had `cred`) may come this long after H2: the person must unlock the passkey first. */
export const PASSKEY_H3_TIMEOUT_MS = 60_000;

export type ErrReason = "unknown_device" | "device_expired" | "bad_signature" | "revoked" | "busy";

// ---- encoding and hashes ----------------------------------------------------------------------------------------

export const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

/** Decodes strict base64url (no padding). Undefined for anything else. */
export function fromB64u(s: unknown): Buffer | undefined {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) return undefined;
  return Buffer.from(s, "base64url");
}

/** `lp(x) = u32be(len(x)) || x`, for each part, joined. */
export function lp(...parts: (Uint8Array | string)[]): Buffer {
  return Buffer.concat(parts.flatMap((p) => {
    const b = typeof p === "string" ? Buffer.from(p, "utf8") : Buffer.from(p);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return [len, b];
  }));
}

export const sha384 = (b: Uint8Array) => createHash("sha384").update(b).digest();

export function transcript2(h1raw: Uint8Array, eD: Uint8Array, nD: Uint8Array, ws: string, leafDER: Uint8Array): Buffer {
  return sha384(lp(L2, h1raw, eD, nD, ws, leafDER));
}

export function transcript3(th2: Uint8Array, sigD: Uint8Array, newDevicePub: Uint8Array = Buffer.alloc(0)): Buffer {
  return sha384(lp(L3, th2, sigD, newDevicePub));
}

/** The WebAuthn challenge of an approval (`id`: question or grant id; `text`: the reply, "" for grant_confirm). */
export function approvalChallenge(th3: Uint8Array, id: string, text: string): Buffer {
  return sha384(lp(LA, th3, id, text));
}

/** Bind the passkey to the exact offer without relying on JSON serialization order. */
export function restartChallenge(th3: Uint8Array, o: RestartOffer): Buffer {
  const { agents, busy, tasks, reviews, questions } = o.impact;
  return sha384(lp(LR, th3, o.id, o.workspace, o.instance, o.route, o.expires,
    String(agents), String(busy), String(tasks), String(reviews), String(questions)));
}

/** `kPD` (phone → daemon) and `kDP` (daemon → phone). */
export function sessionKeys(z: Uint8Array, th3: Uint8Array): { kPD: Buffer; kDP: Buffer } {
  const okm = Buffer.from(hkdfSync("sha384", z, th3, LK, 64));
  return { kPD: okm.subarray(0, 32), kDP: okm.subarray(32, 64) };
}

/** The hash an ECDSA key signs with: SHA-256 for P-256, SHA-384 for P-384. Throws for any other key. */
export function ecdsaHash(key: KeyObject): "sha256" | "sha384" {
  const curve = key.asymmetricKeyType === "ec" ? key.asymmetricKeyDetails?.namedCurve : undefined;
  if (curve === "prime256v1" || curve === "P-256") return "sha256";
  if (curve === "secp384r1" || curve === "P-384") return "sha384";
  throw new Error("the key must be an EC P-256 or P-384 key");
}

/** ECDSA signature (DER) over `data`. */
export function ecdsaSign(key: KeyObject, data: Uint8Array): Buffer {
  return sign(ecdsaHash(key), data, { key, dsaEncoding: "der" });
}

/** Checks an ECDSA signature (DER). False for a bad key, a bad signature or any parse error. */
export function ecdsaVerify(key: KeyObject, data: Uint8Array, sig: Uint8Array): boolean {
  try {
    return verify(ecdsaHash(key), data, { key, dsaEncoding: "der" }, sig);
  } catch {
    return false;
  }
}

/** An EC P-256 or P-384 public key from SPKI DER bytes. Undefined for anything else. */
export function ecPublicKey(spki: Uint8Array | undefined): KeyObject | undefined {
  if (!spki?.length) return undefined;
  try {
    const key = createPublicKey({ key: Buffer.from(spki), format: "der", type: "spki" });
    ecdsaHash(key);
    return key;
  } catch {
    return undefined;
  }
}

/** The DER certificates of a PEM text, in order. */
export function pemChain(pem: string): Buffer[] {
  return [...pem.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)].map((m) => Buffer.from(m[1]!.replace(/\s+/g, ""), "base64"));
}

// ---- sealed frames ----------------------------------------------------------------------------------------------

/** AES-256-GCM, nonce = 4 zero bytes || u64be(counter). The counter starts at 0 and is never sent. */
export class FrameKey {
  private counter = 0n;
  constructor(private key: Uint8Array) {}

  private nonce(): Buffer {
    const n = Buffer.alloc(12);
    n.writeBigUInt64BE(this.counter, 4);
    this.counter++;
    return n;
  }

  seal(plaintext: Uint8Array): Buffer {
    const c = createCipheriv("aes-256-gcm", this.key, this.nonce());
    return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
  }

  /** Throws when the frame does not open (tampered, replayed, out of order, wrong key). */
  open(frame: Uint8Array): Buffer {
    if (frame.length < 16) throw new Error("short frame");
    const f = Buffer.from(frame);
    const d = createDecipheriv("aes-256-gcm", this.key, this.nonce());
    d.setAuthTag(f.subarray(f.length - 16));
    return Buffer.concat([d.update(f.subarray(0, f.length - 16)), d.final()]);
  }
}

// ---- the daemon side --------------------------------------------------------------------------------------------

/** The daemon's TLS identity now: the chain (leaf first, DER) and its private key. Read for each handshake. */
export interface TlsIdentity {
  chain: Buffer[];
  key: KeyObject;
}

/** What the phone authenticated as, after H3. */
export interface PhoneIdentity {
  deviceId: string;
  /** The device (and passkey) name. */
  name: string;
  passkeyId: string;
  expires: string;
}

export type H1 = { dev: string; cred: null } | { dev: null; cred: string };

/** A check the daemon makes with its devices. Returns the identity, or the error reason to send. */
export type Check = PhoneIdentity | ErrReason;

/** What a session needs from the daemon. */
export interface SessionHost {
  workspace: string;
  tls(): TlsIdentity | undefined;
  /** At H1: is this device or passkey known and usable? Null: go on; a reason: send `err` and close. */
  precheck(h1: H1): ErrReason | null;
  /** H3 with a device key: the device's public key check is done here (the session gives TH3 and the signature). */
  deviceLogin(deviceId: string, th3: Buffer, sig: Buffer, session?: PhoneSession): Check;
  /** H3 with the passkey: checks the assertion (challenge TH3) and saves `newDevice` in place of the old devices. */
  passkeyLogin(credId: string, th3: Buffer, webauthn: unknown, newDevice: { name: string; publicKey: string }, session?: PhoneSession): Promise<Check>;
  restartCapability?(session: PhoneSession): { instance: string; managed?: true } | undefined;
  /** The session is open: the first sealed frame (`phone_welcome`) is sent. */
  opened(session: PhoneSession): void;
  /** Any close after `opened`, once. */
  closed(session: PhoneSession): void;
  /** One sealed message from the phone, parsed. */
  message(session: PhoneSession, msg: Record<string, unknown>): void;
  log?(line: string): void;
}

export interface Transport {
  send(bytes: Uint8Array): void;
  /** Ends the transport. The session calls it once. */
  close(): void;
}

type State = "h1" | "h3" | "checking" | "open" | "closed";

let sessionSeq = 0;

/**
 * One phone session on the daemon side. Call `onBytes` per frame and `onClose` when the transport ends. Any wrong
 * frame closes the session.
 */
export class PhoneSession {
  readonly id = ++sessionSeq;
  /** A random reference for the audit log (the sequence number starts again with each daemon). */
  readonly ref = randomBytes(6).toString("base64url");
  private state: State = "h1";
  private ecdh?: ECDH;
  private h1raw?: Buffer;
  private h1?: H1;
  private ePhone?: Buffer;
  private th2?: Buffer;
  private sigD?: Buffer;
  /** TH3, kept for approval challenges. */
  th3?: Buffer;
  private rx?: FrameKey;
  private tx?: FrameKey;
  private timer?: ReturnType<typeof setTimeout>;
  identity?: PhoneIdentity;
  /** Opt in to the welcome extension in H1, which is covered by the signed transcript. */
  wantsRestart = false;
  expiresAt = 0;

  constructor(private host: SessionHost, private transport: Transport, readonly opts: { viaPipe: boolean; ttlMs?: number; handshakeMs?: number; passkeyMs?: number; now?: () => number }) {
    this.timer = setTimeout(() => this.close(), opts.handshakeMs ?? HANDSHAKE_TIMEOUT_MS);
  }

  get isOpen() {
    return this.state === "open";
  }

  /** The phone logged in with its passkey (H1 `cred`), not a device key. */
  get byPasskey() {
    return this.h1?.cred != null;
  }

  /** "LAN" or "relay", for notices. */
  get via() {
    return this.opts.viaPipe ? "relay" : "LAN";
  }

  onBytes(bytes: Uint8Array) {
    if (this.state === "closed") return;
    try {
      this.step(Buffer.from(bytes));
    } catch (e) {
      this.host.log?.(`kmalu phone: session closed: ${(e as Error).message}`);
      this.close();
    }
  }

  onClose() {
    this.close(false);
  }

  /** Sends one view-protocol message, sealed. Does nothing once closed. */
  sendMessage(msg: unknown) {
    if (this.state !== "open") return;
    const plain = Buffer.from(JSON.stringify(msg), "utf8");
    if (plain.length > MAX_PLAINTEXT) {
      this.host.log?.("kmalu phone: dropped a message over 1 MiB");
      return;
    }
    this.transport.send(this.tx!.seal(plain));
  }

  close(closeTransport = true) {
    if (this.state === "closed") return;
    const wasOpen = this.state === "open";
    this.state = "closed";
    clearTimeout(this.timer);
    this.ecdh = undefined;
    if (closeTransport) {
      try {
        this.transport.close();
      } catch {
        // gone already
      }
    }
    if (wasOpen) this.host.closed(this);
  }

  /** Sends `err` with this reason and closes (the daemon has no room for another session, for example). */
  refuse(reason: ErrReason) {
    this.fail(reason);
  }

  private fail(reason: ErrReason) {
    if (this.state === "closed") return;
    this.transport.send(Buffer.from(JSON.stringify({ t: "err", reason })));
    this.close();
  }

  private step(frame: Buffer) {
    switch (this.state) {
      case "h1":
        return this.onH1(frame);
      case "h3":
        return this.onH3(frame);
      case "open":
        return this.onSealed(frame);
      default:
        throw new Error(this.state === "checking" ? "frame before the handshake ended" : "closed");
    }
  }

  private onH1(raw: Buffer) {
    const m = handshake(raw, "h1");
    const e = fromB64u(m.e);
    const n = fromB64u(m.n);
    if (m.v !== 1) throw new Error("unknown version");
    if (!e || e.length !== 97 || e[0] !== 4) throw new Error("bad H1 key");
    if (!n || n.length !== 32) throw new Error("bad H1 nonce");
    const dev = m.dev ?? null;
    const cred = m.cred ?? null;
    if ((dev === null) === (cred === null) || (dev !== null && typeof dev !== "string") || (cred !== null && typeof cred !== "string")) {
      throw new Error("H1 needs one of dev and cred");
    }
    this.wantsRestart = m.restart === true;
    this.h1 = dev !== null ? { dev, cred: null } : { dev: null, cred: cred as string };
    const why = this.host.precheck(this.h1);
    if (why) return this.fail(why);
    const tls = this.host.tls();
    if (!tls?.chain.length) throw new Error("no TLS certificate to sign with");
    this.ecdh = createECDH("secp384r1");
    const eD = this.ecdh.generateKeys();
    this.ecdh.computeSecret(e); // throws for a point that is not on the curve
    const nD = randomBytes(32);
    const ws = this.host.workspace;
    this.h1raw = raw;
    this.ePhone = e;
    this.th2 = transcript2(raw, eD, nD, ws, tls.chain[0]!);
    this.sigD = ecdsaSign(tls.key, this.th2);
    this.state = "h3";
    this.transport.send(Buffer.from(JSON.stringify({ t: "h2", e: b64u(eD), n: b64u(nD), ws, chain: tls.chain.map(b64u), sig: b64u(this.sigD) })));
    if (this.h1.cred !== null) {
      // A passkey H3 needs the person: more time, counted from H2.
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.close(), this.opts.passkeyMs ?? PASSKEY_H3_TIMEOUT_MS);
    }
  }

  private onH3(raw: Buffer) {
    const m = handshake(raw, "h3");
    const h1 = this.h1!;
    if (h1.dev !== null) {
      const sig = fromB64u(m.sig);
      if (!sig || m.webauthn !== undefined) throw new Error("H3 needs sig for a device key");
      const th3 = transcript3(this.th2!, this.sigD!);
      const r = this.host.deviceLogin(h1.dev, th3, sig, this);
      if (typeof r === "string") return this.fail(r);
      return this.open(th3, r);
    }
    const nd = m.newDevice as { name?: unknown; publicKey?: unknown } | undefined;
    const pub = fromB64u(nd?.publicKey);
    const normalized = typeof nd?.publicKey === "string" && ecPublicKey(pub) ? deviceKey(nd.publicKey) : null;
    if (!m.webauthn || typeof m.webauthn !== "object" || typeof nd?.name !== "string" || !normalized) {
      throw new Error("H3 needs webauthn and newDevice for a passkey");
    }
    // The same names as pairing. The daemon keeps the passkey's own name for the device anyway.
    if (!NAME.test(nd.name)) throw new Error("bad newDevice name");
    const th3 = transcript3(this.th2!, this.sigD!, pub);
    this.state = "checking";
    void this.host.passkeyLogin(h1.cred, th3, m.webauthn, { name: nd.name, publicKey: normalized }, this).then(
      (r) => {
        if (this.state !== "checking") return;
        if (typeof r === "string") return this.fail(r);
        this.open(th3, r);
      },
      (e) => {
        this.host.log?.(`kmalu phone: passkey check failed: ${(e as Error).message}`);
        this.fail("bad_signature");
      },
    );
  }

  private open(th3: Buffer, identity: PhoneIdentity) {
    const z = this.ecdh!.computeSecret(this.ePhone!);
    const { kPD, kDP } = sessionKeys(z, th3);
    this.ecdh = undefined;
    this.th3 = th3;
    this.rx = new FrameKey(kPD);
    this.tx = new FrameKey(kDP);
    this.identity = identity;
    this.state = "open";
    clearTimeout(this.timer);
    // The session ends at the TTL, or when the device key expires if that comes first.
    const now = (this.opts.now ?? Date.now)();
    this.expiresAt = Math.min(now + (this.opts.ttlMs ?? SESSION_TTL_MS), Date.parse(identity.expires));
    this.timer = setTimeout(() => this.close(), Math.max(0, this.expiresAt - now));
    this.sendMessage({ type: "phone_welcome", deviceId: identity.deviceId, expires: identity.expires,
      workspace: this.host.workspace, restart: this.wantsRestart ? this.host.restartCapability?.(this) : undefined });
    this.host.opened(this);
  }

  private onSealed(frame: Buffer) {
    if (frame.length > MAX_WIRE_FRAME) throw new Error("frame too big");
    const plain = this.rx!.open(frame);
    if (plain.length > MAX_PLAINTEXT) throw new Error("message too big");
    const msg = JSON.parse(plain.toString("utf8")) as unknown;
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw new Error("a message must be a JSON object");
    this.host.message(this, msg as Record<string, unknown>);
  }
}

/** Parses a handshake frame and checks its `t`. Throws on anything else. */
function handshake(raw: Buffer, t: string): Record<string, unknown> {
  if (raw.length > MAX_HANDSHAKE) throw new Error("handshake frame too big");
  const m = JSON.parse(raw.toString("utf8")) as unknown;
  if (!m || typeof m !== "object" || Array.isArray(m) || (m as { t?: unknown }).t !== t) throw new Error(`expected ${t}`);
  return m as Record<string, unknown>;
}
