// A test phone: the phone side of the handshake and the sealed frames, with a software passkey. Used by the tests,
// and a short reference for the app (docs/phone.md, "Session").
import { createECDH, createHash, generateKeyPairSync, randomBytes, X509Certificate, type KeyObject } from "node:crypto";
import type { Device, Devices, Passkey } from "./devices";
import { FakeAuthenticator, FLAG_UP, FLAG_UV } from "./fake-authenticator";
import {
  approvalChallenge,
  b64u,
  ecdsaSign,
  ecdsaVerify,
  FrameKey,
  fromB64u,
  sessionKeys,
  transcript2,
  transcript3,
} from "./session";

export const TEST_RP_ID = "relay.example.com";
export const TEST_ORIGIN = "android:apk-key-hash:dGVzdA";

/** A software passkey (ES256, user present and verified) that counts its uses, on top of FakeAuthenticator. */
export class SoftPasskey {
  private auth = new FakeAuthenticator();
  readonly id = this.auth.id;
  readonly publicKey = this.auth.spki;
  signCount = 0;
  uv = true;

  constructor(readonly rpId = TEST_RP_ID, readonly origin = TEST_ORIGIN) {}

  /** An AuthenticationResponseJSON for `challenge` (raw bytes; sent as b64u in clientDataJSON). */
  assert(challenge: Uint8Array, over: { origin?: string; rpId?: string; type?: string } = {}) {
    this.signCount++;
    return this.auth.get({
      challenge: b64u(challenge), rpId: over.rpId ?? this.rpId, origin: over.origin ?? this.origin, type: over.type,
      flags: FLAG_UP | (this.uv ? FLAG_UV : 0), signCount: this.signCount,
    });
  }
}

/** A device key of the app (P-256 by default). */
export function deviceKey(curve: "prime256v1" | "secp384r1" = "prime256v1") {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: curve });
  return { key: privateKey, publicKey: b64u(publicKey.export({ type: "spki", format: "der" })) };
}

/** Saves a paired phone in `devices` (what pairing does), with a device key that expires in `days`. */
export function pairTestPhone(devices: Devices, name = "phone1", days = 30, now = Date.now()) {
  const passkey = new SoftPasskey();
  const dk = deviceKey();
  const created = new Date(now).toISOString();
  const p: Passkey = { id: passkey.id, name, publicKey: passkey.publicKey, alg: -7, signCount: 0, created, lastUsed: null };
  const d: Device = { id: b64u(randomBytes(16)), name, passkeyId: passkey.id, publicKey: dk.publicKey, created, lastUsed: null, expires: new Date(now + days * 86_400_000).toISOString() };
  devices.addPasskey(p, d);
  return { passkey, device: { id: d.id, key: dk.key, publicKey: dk.publicKey } };
}

export interface TestPhoneOptions {
  restart?: boolean;
  /** The workspace name the phone paired with. */
  workspace: string;
  /** b64u SHA-256 of the TLS leaf SPKI, from pairing. Unset: not checked. */
  certPin?: string;
  /** Log in with this device key (H1 `dev`). */
  device?: { id: string; key: KeyObject };
  /** Log in with this passkey (H1 `cred`), making a new device key. */
  passkey?: SoftPasskey;
  /** The name of the new device key (passkey login). */
  name?: string;
}

/** The phone side of one session. `h1()`, then `h3(h2Bytes)`, then `seal` and `open`. */
export class TestPhone {
  private ecdh = createECDH("secp384r1");
  private h1raw?: Buffer;
  private tx?: FrameKey;
  private rx?: FrameKey;
  th3?: Buffer;
  /** The new device key after a passkey login. */
  newDevice?: { key: KeyObject; publicKey: string };

  constructor(readonly opts: TestPhoneOptions) {}

  h1(): Buffer {
    const { device, passkey } = this.opts;
    this.h1raw = Buffer.from(JSON.stringify({
      t: "h1", v: 1, restart: this.opts.restart, e: b64u(this.ecdh.generateKeys()), n: b64u(randomBytes(32)),
      dev: passkey ? null : device!.id, cred: passkey ? passkey.id : null,
    }));
    return this.h1raw;
  }

  /** Checks H2 (signature, workspace, pin) and returns H3. Throws with the reason when H2 is wrong or an `err`. */
  h3(raw: Uint8Array): Buffer {
    const m = JSON.parse(Buffer.from(raw).toString("utf8")) as Record<string, unknown>;
    if (m.t === "err") throw new Error(`daemon: ${String(m.reason)}`);
    if (m.t !== "h2") throw new Error("expected h2");
    const eD = fromB64u(m.e)!;
    const nD = fromB64u(m.n)!;
    const chain = (m.chain as string[]).map((c) => fromB64u(c)!);
    const sigD = fromB64u(m.sig)!;
    const leaf = new X509Certificate(chain[0]!);
    // The real app also checks the chain against the system roots, the host name and the dates.
    if (m.ws !== this.opts.workspace) throw new Error("wrong workspace");
    if (this.opts.certPin && certPin(leaf) !== this.opts.certPin) throw new Error("certificate pin mismatch");
    const th2 = transcript2(this.h1raw!, eD, nD, m.ws as string, chain[0]!);
    if (!ecdsaVerify(leaf.publicKey, th2, sigD)) throw new Error("bad H2 signature");
    let h3: Record<string, unknown>;
    if (this.opts.passkey) {
      this.newDevice = deviceKey();
      const pub = Buffer.from(this.newDevice.publicKey, "base64url");
      this.th3 = transcript3(th2, sigD, pub);
      h3 = { t: "h3", webauthn: this.opts.passkey.assert(this.th3), newDevice: { name: this.opts.name ?? "phone1", publicKey: this.newDevice.publicKey } };
    } else {
      this.th3 = transcript3(th2, sigD);
      h3 = { t: "h3", sig: b64u(ecdsaSign(this.opts.device!.key, this.th3)) };
    }
    const { kPD, kDP } = sessionKeys(this.ecdh.computeSecret(eD), this.th3);
    this.tx = new FrameKey(kPD);
    this.rx = new FrameKey(kDP);
    return Buffer.from(JSON.stringify(h3));
  }

  seal(msg: unknown): Buffer {
    return this.tx!.seal(Buffer.from(JSON.stringify(msg)));
  }

  /** Opens one daemon frame. A plain `{t:"err"}` frame throws with its reason. */
  open(frame: Uint8Array): Record<string, unknown> {
    try {
      return JSON.parse(this.rx!.open(frame).toString("utf8"));
    } catch (e) {
      const plain = tryJson(frame);
      if (plain?.t === "err") throw new Error(`daemon: ${String(plain.reason)}`);
      throw e;
    }
  }

  /** The `webauthn` field of an approval (`id`: question or grant id; `text`: the reply, "" for grant_confirm). */
  approve(id: string, text: string) {
    return this.opts.passkey!.assert(approvalChallenge(this.th3!, id, text));
  }

  /** The `webauthn` field of an `input` whose text approves something ("lgtm 12"): the id is the word "input". */
  approveInput(text: string) {
    return this.approve("input", text);
  }
}

/** b64u SHA-256 of a certificate's SPKI (the pairing `certPin`). */
export function certPin(cert: X509Certificate): string {
  const spki = cert.publicKey.export({ type: "spki", format: "der" });
  return b64u(createHash("sha256").update(spki).digest());
}

/** A copy on a plain ArrayBuffer (what WebSocket.send takes). */
const bin = (b: Uint8Array) => new Uint8Array(b);

function tryJson(b: Uint8Array): Record<string, unknown> | undefined {
  try {
    return JSON.parse(Buffer.from(b).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** A phone over a WebSocket (`wss://.../phone`, or a fake relay's phone side). Messages queue up for `next`. */
export async function connectPhone(url: string, phone: TestPhone, ws = new WebSocket(url, { tls: { rejectUnauthorized: false } } as never)) {
  ws.binaryType = "arraybuffer";
  const queue: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  let failure: Error | undefined;
  let open = false;
  const closed = new Promise<void>((resolve) => {
    ws.onclose = () => {
      failure ??= new Error("closed");
      for (const w of waiters.splice(0)) w();
      resolve();
    };
  });
  const handshake = Promise.withResolvers<void>();
  ws.onmessage = (ev) => {
    const data = Buffer.from(ev.data as ArrayBuffer);
    try {
      if (!open) {
        ws.send(bin(phone.h3(data)));
        open = true;
        handshake.resolve();
        return;
      }
      queue.push(phone.open(data));
    } catch (e) {
      failure = e as Error;
      handshake.reject(failure);
      ws.close();
    }
    for (const w of waiters.splice(0)) w();
  };
  void closed.then(() => handshake.reject(failure));
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("phone WebSocket failed"));
  });
  ws.send(bin(phone.h1()));
  await handshake.promise;
  /** The next message that matches, in order. Rejects when the session ends first. */
  const next = async (match: (m: Record<string, unknown>) => boolean = () => true, timeoutMs = 5000): Promise<Record<string, unknown>> => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const i = queue.findIndex(match);
      if (i >= 0) return queue.splice(i, 1)[0]!;
      if (failure) throw failure;
      if (Date.now() > until) throw new Error("timed out waiting for a phone message");
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
    }
  };
  return {
    ws,
    send: (msg: unknown) => ws.send(bin(phone.seal(msg))),
    sendRaw: (b: Uint8Array) => ws.send(bin(b)),
    next,
    closed,
    get error() {
      return failure;
    },
  };
}
