// The daemon side of phone sessions: checks devices and passkeys, and joins each open session to the daemon as a
// `view` client with the web page's allowed set plus `history_before` (docs/phone.md, "Session").
import type { ClientMessage, DaemonMessage } from "../daemon/protocol";
import type { Conn } from "../daemon/server";
import { badFields, WEB_ALLOWED } from "../web/server";
import type { AuditEntry, PhoneAudit } from "./audit";
import { isExpired, newDeviceId, type Devices, type Revoked } from "./devices";
import { approvalChallenge, ecdsaVerify, ecPublicKey, fromB64u, PhoneSession, type Check, type ErrReason, type H1, type SessionHost, type TlsIdentity, type Transport } from "./session";
import { checkAssertion, type PasskeyPolicy } from "./webauthn";

/** Message types a phone may send: the web page's set plus `history_before`. `grant_confirm` needs the passkey. */
export const PHONE_ALLOWED = new Set([...WEB_ALLOWED, "history_before", "grant_confirm"]);

/** Max open (logged in) phone sessions, LAN and relay together. One more gets `busy`. */
export const MAX_SESSIONS = 16;
/** Max sessions still in the handshake at once, apart from the open ones. One more gets `busy` at once. */
export const MAX_HANDSHAKES = 4;

/** The daemon's answer to phone text that would approve a daemon restart. The phone can never do that. */
export const NO_RESTART = "the phone cannot approve a daemon restart. Run kmalu restart on the computer";

/** Read-only message types: not written to the audit log. */
const READS = new Set(["status", "subscribe", "unsubscribe", "history_before"]);

/** A phone message that needs a passkey assertion over (`id`, `text`). An error goes back with `re`. */
export interface PasskeyNeed {
  id: string;
  text: string;
  re: string;
}

/** The daemon side for phone connections: like the web bridge, but each message says if a passkey held for it. */
export interface PhoneBridge {
  open(conn: Conn): void;
  message(conn: Conn, msg: ClientMessage, from: { passkey: boolean }): void;
  closed(conn: Conn): void;
}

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
  bridge: PhoneBridge;
  /**
   * Does this message need the passkey (an approval question, approval text such as "lgtm 12")? The daemon
   * decides, and checks again when the message reaches it. `grant_confirm` always needs it.
   */
  needsPasskey: (msg: Record<string, unknown>) => PasskeyNeed | null;
  /** `.kmalu/phone-audit.jsonl`. */
  audit?: PhoneAudit;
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
  private pendingMessages = 0;
  private pendingLogins = 0;
  private restarting = false;

  /** Include handshakes and the entire per-session queue, including pending passkey checks. */
  get busy() {
    return this.pendingMessages > 0 || this.pendingLogins > 0 || this.sessions.size > this.open.size;
  }

  beginRestart() {
    this.restarting = true;
  }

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
    }, { viaPipe, ttlMs: this.opts.ttlMs, now: this.opts.now });
    if (this.restarting || this.sessions.size - this.open.size >= MAX_HANDSHAKES) {
      // After the caller has kept the session, so a transport that closes at once finds it.
      queueMicrotask(() => s.refuse("busy"));
      return s;
    }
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
    if (this.open.size >= MAX_SESSIONS) return "busy";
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

  deviceLogin(deviceId: string, th3: Buffer, sig: Buffer, session?: PhoneSession): Check {
    const { devices } = this.opts;
    const d = devices.device(deviceId);
    const r = ((): Check => {
      if (!d || !devices.passkey(d.passkeyId)) return "revoked";
      if (isExpired(d, this.now)) return "device_expired";
      const key = ecPublicKey(fromB64u(d.publicKey));
      if (!key || !ecdsaVerify(key, th3, sig)) return "bad_signature";
      if (this.open.size >= MAX_SESSIONS) return "busy";
      devices.touch(d.id);
      return { deviceId: d.id, name: d.name, passkeyId: d.passkeyId, expires: d.expires };
    })();
    if (typeof r === "string" && session) this.audit(session, d?.name ?? "unknown", "login", r, false);
    return r;
  }

  async passkeyLogin(credId: string, th3: Buffer, webauthn: unknown, newDevice: { name: string; publicKey: string }, session?: PhoneSession): Promise<Check> {
    const { devices } = this.opts;
    const settings = this.opts.settings();
    const passkey = devices.passkey(credId);
    const fail = (r: Check & string) => {
      if (session) this.audit(session, passkey?.name ?? "unknown", "login", r, false);
      return r;
    };
    if (!passkey) return fail("revoked");
    // A disconnected session can still be finishing an asynchronous login.
    this.pendingLogins++;
    let count;
    try {
      count = await checkAssertion(settings, passkey, webauthn, th3);
    } finally {
      this.pendingLogins--;
    }
    if (count === null) return fail("bad_signature");
    if (!devices.passkey(credId)) return fail("revoked"); // revoked while the check ran
    if (this.open.size >= MAX_SESSIONS) return fail("busy");
    if (!devices.usePasskey(credId, count)) return fail("bad_signature");
    const now = new Date(this.now);
    // The device takes the passkey's name, whatever the phone sent (devices.ts).
    const { device, removed } = devices.replaceDevices(credId, {
      id: newDeviceId(),
      name: passkey.name,
      passkeyId: credId,
      publicKey: newDevice.publicKey,
      created: now.toISOString(),
      lastUsed: now.toISOString(),
      expires: new Date(this.now + settings.device_days * 86_400_000).toISOString(),
    });
    // The old device keys are gone: their sessions end too.
    const gone = new Set(removed.map((d) => d.id));
    for (const s of this.open.keys()) if (gone.has(s.identity!.deviceId)) s.close();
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
    this.audit(s, s.identity!.name, "login", "ok", s.byPasskey);
    this.opts.notice(`Phone '${s.identity!.name}' connected (${s.via})`);
  }

  closed(s: PhoneSession) {
    this.sessions.delete(s);
    const o = this.open.get(s);
    if (!o) return;
    this.open.delete(s);
    this.opts.bridge.closed(o.conn);
    this.audit(s, s.identity!.name, "close", "ok", false);
    this.opts.notice(`Phone '${s.identity!.name}' disconnected (${s.via})`);
  }

  message(s: PhoneSession, msg: Record<string, unknown>) {
    const o = this.open.get(s);
    if (!o) return;
    if (this.restarting) return o.conn.send({ type: "error", message: "daemon restarting, retry when reconnected" });
    this.pendingMessages++;
    o.chain = o.chain.then(() => this.handle(s, o.conn, msg)).catch((e) => {
      this.opts.log(`kmalu phone: ${(e as Error).message}`);
    }).finally(() => { this.pendingMessages--; });
  }

  private async handle(s: PhoneSession, conn: Conn, msg: Record<string, unknown>) {
    if (!s.isOpen) return;
    const type = msg.type;
    const audit = (outcome: string, passkey = false) => {
      if (typeof type !== "string" || !READS.has(type) || outcome !== "ok") this.audit(s, s.identity!.name, typeof type === "string" ? type : "unknown", outcome, passkey);
    };
    if (typeof type !== "string") {
      audit("bad_message");
      return conn.send({ type: "error", message: "a message needs a type" });
    }
    if (!PHONE_ALLOWED.has(type)) {
      audit("not_allowed");
      return conn.send({ type: "error", message: "not allowed from a phone", re: type });
    }
    const bad = type === "grant_confirm" ? (typeof msg.id === "string" ? null : "id must be a string") : badFields(msg);
    if (bad) {
      audit("bad_message");
      return conn.send({ type: "error", message: bad, re: type });
    }
    const { webauthn, ...rest } = msg;
    const need: PasskeyNeed | null = type === "grant_confirm" ? { id: msg.id as string, text: "", re: msg.id as string } : this.opts.needsPasskey(rest);
    let passkey = false;
    if (need) {
      if (webauthn === undefined) {
        audit("approval_needs_passkey");
        return conn.send({ type: "error", re: need.re, message: "approval_needs_passkey" });
      }
      if (!await this.approve(s, need.id, need.text, webauthn)) {
        audit("bad_passkey");
        return conn.send({ type: "error", re: need.re, message: "approval_needs_passkey" });
      }
      if (!s.isOpen) return;
      passkey = true;
    }
    // The daemon answers a refusal at once: note it for the audit log.
    let outcome = "ok";
    const send = conn.send;
    conn.send = (m: DaemonMessage) => {
      if (m.type === "error" && outcome === "ok") outcome = m.message === "approval_needs_passkey" ? m.message : m.message === NO_RESTART ? "refused" : "error";
      send(m);
    };
    try {
      this.opts.bridge.message(conn, rest as never, { passkey });
    } catch (e) {
      outcome = "error";
      send({ type: "error", message: (e as Error).message, re: type });
    } finally {
      conn.send = send;
    }
    audit(outcome, passkey);
  }

  /** Checks the passkey assertion of one approval and saves the new sign count. */
  private async approve(s: PhoneSession, id: string, text: string, webauthn: unknown): Promise<boolean> {
    const { devices } = this.opts;
    const passkey = devices.passkey(s.identity!.passkeyId);
    if (!passkey) return false;
    const count = await checkAssertion(this.opts.settings(), passkey, webauthn, approvalChallenge(s.th3!, id, text));
    if (count === null || !devices.passkey(passkey.id)) return false;
    return devices.usePasskey(passkey.id, count);
  }

  private audit(s: PhoneSession, device: string, action: string, outcome: string, passkey: boolean) {
    const entry: AuditEntry = { device, session: s.ref, route: s.opts.viaPipe ? "relay" : "lan", action, outcome, passkey };
    this.opts.audit?.write(entry);
  }

  /** `kmalu devices revoke`: the sessions of those devices and passkeys close at once. */
  private revoked(r: Revoked) {
    const devices = new Set(r.devices.map((d) => d.id));
    const passkeys = new Set(r.passkeys.map((p) => p.id));
    for (const s of [...this.open.keys()]) {
      const id = s.identity!;
      if (!devices.has(id.deviceId) && !passkeys.has(id.passkeyId)) continue;
      s.sendMessage({ type: "error", message: "revoked" });
      this.audit(s, id.name, "revoked", "ok", false);
      s.close();
    }
  }
}
