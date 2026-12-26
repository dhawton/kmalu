// A software WebAuthn authenticator for tests: a P-256 passkey, clientDataJSON and authData built by hand.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

// ---- a small CBOR encoder (only what WebAuthn needs) --------------------------------------------------------------

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor> | { [k: string]: Cbor };

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

export function cbor(v: Cbor): Buffer {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") {
    const b = Buffer.from(v, "utf8");
    return Buffer.concat([head(3, b.length), b]);
  }
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  const entries = v instanceof Map ? [...v.entries()] : Object.entries(v);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

// ---- the authenticator ----------------------------------------------------------------------------------------------

export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_AT = 0x40;

export interface CreateOptions {
  challenge: string;
  rpId: string;
  origin: string;
  type?: string;
  flags?: number;
  signCount?: number;
}

export class FakeAuthenticator {
  readonly credentialId = randomBytes(16);
  /** The passkey's signing key. */
  readonly signer: KeyObject;
  readonly publicKey: KeyObject;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    this.signer = privateKey;
    this.publicKey = publicKey;
  }

  get id() {
    return this.credentialId.toString("base64url");
  }

  /** The SPKI DER b64u of the passkey (what devices.json keeps). */
  get spki() {
    return this.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  }

  /** COSE_Key of the public key: EC2, ES256, P-256. */
  cose(): Buffer {
    const jwk = this.publicKey.export({ format: "jwk" });
    return cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
  }

  /** A RegistrationResponseJSON for `navigator.credentials.create`, attestation "none". */
  create(o: CreateOptions) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: o.type ?? "webauthn.create", challenge: o.challenge, origin: o.origin }));
    const count = Buffer.alloc(4);
    count.writeUInt32BE(o.signCount ?? 0);
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([
      createHash("sha256").update(o.rpId).digest(),
      Buffer.from([o.flags ?? FLAG_UP | FLAG_UV | FLAG_AT]),
      count,
      Buffer.alloc(16), // AAGUID
      idLen,
      this.credentialId,
      this.cose(),
    ]);
    const attestationObject = cbor({ fmt: "none", attStmt: {}, authData });
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        attestationObject: attestationObject.toString("base64url"),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    };
  }

  /** An AuthenticationResponseJSON for `navigator.credentials.get`: an assertion over `challenge` (b64u). */
  get(o: GetOptions): FakeAssertion {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: o.type ?? "webauthn.get", challenge: o.challenge, origin: o.origin }));
    const count = Buffer.alloc(4);
    count.writeUInt32BE(o.signCount ?? 0);
    const authData = Buffer.concat([createHash("sha256").update(o.rpId).digest(), Buffer.from([o.flags ?? FLAG_UP | FLAG_UV]), count]);
    const signature = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]), { key: this.signer, dsaEncoding: "der" });
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: { clientDataJSON: clientDataJSON.toString("base64url"), authenticatorData: authData.toString("base64url"), signature: signature.toString("base64url") },
      clientExtensionResults: {},
    };
  }
}

export interface GetOptions {
  /** b64u. */
  challenge: string;
  rpId: string;
  origin: string;
  type?: string;
  flags?: number;
  signCount?: number;
}

export interface FakeAssertion {
  id: string;
  rawId: string;
  type: "public-key";
  response: { clientDataJSON: string; authenticatorData: string; signature: string };
  clientExtensionResults: Record<string, never>;
}

/** A device key as the phone app makes it: EC P-256 (or P-384), SPKI DER b64u. */
export function deviceKeyPair(curve: "prime256v1" | "secp384r1" = "prime256v1") {
  const pair = generateKeyPairSync("ec", { namedCurve: curve });
  return { ...pair, spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url") };
}
