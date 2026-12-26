// Passkey assertions from the phone (H3 with the passkey, and approvals), checked with @simplewebauthn/server.
import { createPublicKey } from "node:crypto";
import { verifyAuthenticationResponse, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { Passkey } from "./devices";
import { b64u } from "./session";

/** The `[phone]` settings a passkey check needs. */
export interface PasskeyPolicy {
  rp_id: string;
  app_origins: string[];
}

/** A P-256 SPKI key (as devices.json keeps it) as the COSE key @simplewebauthn wants. */
export function spkiToCose(spki: string): Uint8Array {
  const jwk = createPublicKey({ key: Buffer.from(spki, "base64url"), format: "der", type: "spki" }).export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) throw new Error("the passkey must be an EC P-256 key");
  // kty EC2 (2), alg ES256 (-7), crv P-256 (1), x, y
  return isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, Buffer.from(jwk.x, "base64url")],
    [-3, Buffer.from(jwk.y, "base64url")],
  ]));
}

/**
 * Checks one assertion of `passkey` over `challenge`: type webauthn.get, origin in app_origins, rpIdHash, user
 * verification, signature and sign count (if non-zero, it must grow). Returns the new sign count, or null when it
 * does not hold.
 */
export async function checkAssertion(policy: PasskeyPolicy, passkey: Passkey, response: unknown, challenge: Uint8Array): Promise<number | null> {
  const r = response as AuthenticationResponseJSON;
  if (!r || typeof r !== "object" || r.id !== passkey.id || r.type !== "public-key" || !r.response || typeof r.response !== "object") return null;
  if (passkey.alg !== -7) return null;
  try {
    const v = await verifyAuthenticationResponse({
      response: r,
      expectedChallenge: b64u(challenge),
      expectedOrigin: policy.app_origins,
      expectedRPID: policy.rp_id,
      expectedType: "webauthn.get",
      credential: { id: passkey.id, publicKey: spkiToCose(passkey.publicKey) as Uint8Array<ArrayBuffer>, counter: passkey.signCount },
      requireUserVerification: true,
    });
    return v.verified && v.authenticationInfo.userVerified ? v.authenticationInfo.newCounter : null;
  } catch {
    return null;
  }
}
