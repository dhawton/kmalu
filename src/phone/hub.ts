// The daemon side of phone sessions: checks devices and passkeys, and joins each open session to the daemon as a
// `view` client with the web page's allowed set plus `history_before` (docs/phone.md, "Session").
import type { Conn } from "../daemon/server";
import { badFields, WEB_ALLOWED, type WebBridge } from "../web/server";
import { isExpired, newDeviceId, type Devices, type Revoked } from "./devices";
import { approvalChallenge, ecdsaVerify, ecPublicKey, fromB64u, PhoneSession, type Check, type ErrReason, type H1, type SessionHost, type TlsIdentity, type Transport } from "./session";
import { checkAssertion, type PasskeyPolicy } from "./webauthn";

/** Message types a phone may send: the web page's set plus `history_before`. `grant_confirm` needs the passkey. */
export const PHONE_ALLOWED = new Set([...WEB_ALLOWED, "history_before", "grant_confirm"]);

/** Max open phone sessions (LAN and relay together). One more gets `busy`. */
export const MAX_SESSIONS = 16;

export interface PhoneSettings extends PasskeyPolicy {
  /** Device key lifetime in days. */
  device_days: number;
}

export interface HubOptions {
  /** The workspace name (`ws` in H2). */
  workspace: string;
  devices: Devices;
  settings: () => PhoneSettings;
  /** The web listener's TLS identity now (it changes on renewal). */
  tls: () => TlsIdentity | undefined;
  /** The own daemon's handler: `open` does `hello` as a `view` client. */
  bridge: WebBridge;
  /** Is this open question an approval (`kind: "approval"`)? */
  isApproval: (id: string) => boolean;
  notice: (text: string) => void;
  log: (line: string) => void;
  now?: () => number;
  ttlMs?: number;
}

interface Open {
  conn: Conn;
  /** Messages run one after the other: a passkey check is async. */
  chain: Promise<void>;
}

let connSeq = 2_000_000;

export class PhoneHub implements SessionHost {
  private sessions = new Set<PhoneSession>();
  private open = new Map<PhoneSession, Open>();
  private offRevoke: () => void;

  constructor(private opts: HubOptions) {
    this.offRevoke = opts.devices.onRevoke((r) => this.revoked(r));
  }

  get workspace() {
    return this.opts.workspace;
  }

  private get now() {
    return (this.opts.now ?? Date.now)();
  }

  log(line: string) {
    this.opts.log(line);
  }

  /** A new transport (a `/phone` WebSocket or a pipe `open`). Feed its frames to the returned session. */
  accept(transport: Transport, viaPipe: boolean): PhoneSession {
    const s = new PhoneSession(this, {
      send: (b) => transport.send(b),
      close: () => {
        this.sessions.delete(s);
        transport.close();
      },
    }, { viaPipe, ttlMs: this.opts.ttlMs });
    this.sessions.add(s);
    return s;
  }

  /** Forget a session whose transport ended. */
  ended(s: PhoneSession) {
    this.sessions.delete(s);
    s.onClose();
  }

  /** Open phone sessions now. */
  count(): number {
    return this.open.size;
  }

  stop() {
    this.offRevoke();
    for (const s of [...this.sessions]) s.close();
  }

  tls() {
    return this.opts.tls();
  }

  precheck(h1: H1): ErrReason | null {
    if (this.sessions.size > MAX_SESSIONS) return "busy";
    const { devices } = this.opts;
    if (h1.dev !== null) {
      const d = devices.device(h1.dev);
      if (!d) return "unknown_device";
      if (isExpired(d, this.now)) return "device_expired";
      if (!devices.passkey(d.passkeyId)) return "revoked";
      return null;
    }
    return devices.passkey(h1.cred) ? null : "revoked";
  }

  deviceLogin(deviceId: string, th3: Buffer, sig: Buffer): Check {
    const { devices } = this.opts;
    const d = devices.device(deviceId);
    if (!d || !devices.passkey(d.passkeyId)) return "revoked";
    if (isExpired(d, this.now)) return "device_expired";
    const key = ecPublicKey(fromB64u(d.publicKey));
    if (!key || !ecdsaVerify(key, th3, sig)) return "bad_signature";
    devices.touch(d.id);
    return { deviceId: d.id, name: d.name, passkeyId: d.passkeyId, expires: d.expires };
  }

  async passkeyLogin(credId: string, th3: Buffer, webauthn: unknown, newDevice: { name: string; publicKey: string }): Promise<Check> {
    const { devices } = this.opts;
    const settings = this.opts.settings();
    const passkey = devices.passkey(credId);
    if (!passkey) return "revoked";
    const count = await checkAssertion(settings, passkey, webauthn, th3);
    if (count === null) return "bad_signature";
    if (!devices.passkey(credId)) return "revoked"; // revoked while the check ran
    devices.setSignCount(credId, count);
    devices.touch(credId);
    const now = new Date(this.now);
    const device = {
      id: newDeviceId(),
      name: newDevice.name,
      passkeyId: credId,
      publicKey: newDevice.publicKey,
      created: now.toISOString(),
      lastUsed: now.toISOString(),
      expires: new Date(this.now + settings.device_days * 86_400_000).toISOString(),
    };
    const removed = new Set(devices.replaceDevices(credId, device).map((d) => d.id));
    // The old device keys are gone: their sessions end too.
    for (const s of this.open.keys()) if (removed.has(s.identity!.deviceId)) s.close();
    return { deviceId: device.id, name: device.name, passkeyId: credId, expires: device.expires };
  }

  opened(s: PhoneSession) {
    const conn: Conn = {
      id: ++connSeq,
      state: {},
      send: (msg) => s.sendMessage(msg),
      close: () => s.close(),
    };
    this.open.set(s, { conn, chain: Promise.resolve() });
    this.opts.bridge.open(conn);
    conn.state.phone = { deviceId: s.identity!.deviceId, viaPipe: s.opts.viaPipe };
    this.opts.notice(`Phone '${s.identity!.name}' connected (${s.via})`);
  }

  closed(s: PhoneSession) {
    this.sessions.delete(s);
    const o = this.open.get(s);
    if (!o) return;
    this.open.delete(s);
    this.opts.bridge.closed(o.conn);
    this.opts.notice(`Phone '${s.identity!.name}' disconnected (${s.via})`);
  }

  message(s: PhoneSession, msg: Record<string, unknown>) {
    const o = this.open.get(s);
    if (!o) return;
    o.chain = o.chain.then(() => this.handle(s, o.conn, msg)).catch((e) => {
      this.opts.log(`kmalu phone: ${(e as Error).message}`);
    });
  }

  private async handle(s: PhoneSession, conn: Conn, msg: Record<string, unknown>) {
    if (!s.isOpen) return;
    const type = msg.type;
    if (typeof type !== "string") return conn.send({ type: "error", message: "a message needs a type" });
    if (!PHONE_ALLOWED.has(type)) return conn.send({ type: "error", message: "not allowed from a phone", re: type });
    const bad = type === "grant_confirm" ? (typeof msg.id === "string" ? null : "id must be a string") : badFields(msg);
    if (bad) return conn.send({ type: "error", message: bad, re: type });
    const { webauthn, ...rest } = msg;
    const approval = type === "grant_confirm"
      ? { id: msg.id as string, text: "" }
      : type === "user_reply" && this.opts.isApproval(msg.re as string) ? { id: msg.re as string, text: msg.text as string } : undefined;
    if (approval) {
      const ok = webauthn !== undefined && await this.approve(s, approval.id, approval.text, webauthn);
      if (!ok) return conn.send({ type: "error", re: approval.id, message: "approval_needs_passkey" });
      if (!s.isOpen) return;
    }
    try {
      this.opts.bridge.message(conn, rest as never);
    } catch (e) {
      conn.send({ type: "error", message: (e as Error).message, re: type });
    }
  }

  /** Checks the passkey assertion of one approval and saves the new sign count. */
  private async approve(s: PhoneSession, id: string, text: string, webauthn: unknown): Promise<boolean> {
    const { devices } = this.opts;
    const passkey = devices.passkey(s.identity!.passkeyId);
    if (!passkey) return false;
    const count = await checkAssertion(this.opts.settings(), passkey, webauthn, approvalChallenge(s.th3!, id, text));
    if (count === null || !devices.passkey(passkey.id)) return false;
    devices.setSignCount(passkey.id, count);
    devices.touch(passkey.id);
    return true;
  }

  /** `kmalu devices revoke`: the sessions of those devices and passkeys close at once. */
  private revoked(r: Revoked) {
    const devices = new Set(r.devices.map((d) => d.id));
    const passkeys = new Set(r.passkeys.map((p) => p.id));
    for (const s of [...this.open.keys()]) {
      const id = s.identity!;
      if (!devices.has(id.deviceId) && !passkeys.has(id.passkeyId)) continue;
      s.sendMessage({ type: "error", message: "revoked" });
      s.close();
    }
  }
}
