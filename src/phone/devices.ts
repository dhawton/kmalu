// The phone devices of a daemon: `.kmalu/devices.json` (docs/phone.md, contract section 2).
//
// A passkey is made once, when a phone pairs. A device key is a short-lived key of the phone app; it belongs to one
// passkey and has an expiry. Revoking a name removes its passkeys and devices; a passkey takes its devices with it.
// The file has mode 0600 and is written atomically (temp file + rename). It holds only public keys.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface Passkey {
  /** Credential id, b64u. */
  id: string;
  name: string;
  /** SPKI DER, b64u. */
  publicKey: string;
  /** COSE algorithm: -7 (ES256). */
  alg: number;
  signCount: number;
  /** RFC 3339. */
  created: string;
  lastUsed: string | null;
}

export interface Device {
  /** b64u of 16 random bytes. */
  id: string;
  name: string;
  /** The passkey that made this device. */
  passkeyId: string;
  /** SPKI DER, b64u, EC P-256 or P-384. */
  publicKey: string;
  /** RFC 3339. */
  created: string;
  lastUsed: string | null;
  expires: string;
}

export interface DevicesFile {
  v: 1;
  /** b64u of 32 random bytes, made once per daemon. The WebAuthn user id. */
  userId: string;
  passkeys: Passkey[];
  devices: Device[];
}

/** What a revoke removed. `devices` holds every removed device, also those that went with their passkey. */
export interface Revoked {
  name: string;
  passkeys: Passkey[];
  devices: Device[];
}

/** A new device id: b64u of 16 random bytes. */
export const newDeviceId = () => randomBytes(16).toString("base64url");

/** True when the device key is past its expiry. */
export function isExpired(device: Pick<Device, "expires">, now = Date.now()): boolean {
  const t = Date.parse(device.expires);
  return !Number.isFinite(t) || t <= now;
}

export class Devices {
  private data?: DevicesFile;
  /** Made in memory, not saved yet: reading the list never makes the file. */
  private fresh = false;
  private listeners = new Set<(r: Revoked) => void>();

  constructor(readonly file: string, private opts: { now?: () => number; log?: (line: string) => void } = {}) {}

  private get now() {
    return (this.opts.now ?? Date.now)();
  }

  private iso() {
    return new Date(this.now).toISOString();
  }

  /** The WebAuthn user id (b64u). Made and saved on first use. */
  get userId(): string {
    const d = this.load();
    if (this.fresh) this.save();
    return d.userId;
  }

  /** A copy of the passkeys and devices. */
  list(): { passkeys: Passkey[]; devices: Device[] } {
    const d = this.load();
    return { passkeys: d.passkeys.map((p) => ({ ...p })), devices: d.devices.map((x) => ({ ...x })) };
  }

  device(id: string): Device | undefined {
    const x = this.load().devices.find((d) => d.id === id);
    return x && { ...x };
  }

  passkey(id: string): Passkey | undefined {
    const p = this.load().passkeys.find((k) => k.id === id);
    return p && { ...p };
  }

  /** True when a passkey or a device has this name. */
  hasName(name: string): boolean {
    const d = this.load();
    return d.passkeys.some((p) => p.name === name) || d.devices.some((x) => x.name === name);
  }

  /** Pairing: saves a new passkey and its first device. Throws when the passkey or device id is known. */
  addPasskey(passkey: Passkey, device: Device): void {
    const d = this.load();
    if (d.passkeys.some((p) => p.id === passkey.id)) throw new Error("this passkey is paired already");
    if (device.passkeyId !== passkey.id) throw new Error("the device does not belong to this passkey");
    if (d.devices.some((x) => x.id === device.id)) throw new Error("device id in use");
    d.passkeys.push({ ...passkey });
    d.devices.push({ ...device });
    this.save();
  }

  /** A passkey login made a new device key: it replaces every device of that passkey. Returns the removed ones. */
  replaceDevices(passkeyId: string, device: Device): Device[] {
    const d = this.load();
    if (!d.passkeys.some((p) => p.id === passkeyId)) throw new Error("unknown passkey");
    if (device.passkeyId !== passkeyId) throw new Error("the device does not belong to this passkey");
    const removed = d.devices.filter((x) => x.passkeyId === passkeyId);
    if (d.devices.some((x) => x.id === device.id && x.passkeyId !== passkeyId)) throw new Error("device id in use");
    d.devices = [...d.devices.filter((x) => x.passkeyId !== passkeyId), { ...device }];
    this.save();
    return removed;
  }

  /** Sets lastUsed to now on a device or a passkey (by id). False when neither is known. */
  touch(id: string): boolean {
    const d = this.load();
    const x = d.devices.find((v) => v.id === id) ?? d.passkeys.find((v) => v.id === id);
    if (!x) return false;
    x.lastUsed = this.iso();
    this.save();
    return true;
  }

  /** Stores a passkey's new signature counter. */
  setSignCount(passkeyId: string, signCount: number): void {
    const p = this.load().passkeys.find((k) => k.id === passkeyId);
    if (!p) throw new Error("unknown passkey");
    p.signCount = signCount;
    this.save();
  }

  /** Removes the passkeys and devices with this name, and the devices of those passkeys. Null when nothing has it. */
  revoke(name: string): Revoked | null {
    const d = this.load();
    const passkeys = d.passkeys.filter((p) => p.name === name);
    const gone = new Set(passkeys.map((p) => p.id));
    const devices = d.devices.filter((x) => x.name === name || gone.has(x.passkeyId));
    if (!passkeys.length && !devices.length) return null;
    const ids = new Set(devices.map((x) => x.id));
    d.passkeys = d.passkeys.filter((p) => !gone.has(p.id));
    d.devices = d.devices.filter((x) => !ids.has(x.id));
    this.save();
    const r: Revoked = { name, passkeys, devices };
    for (const fn of this.listeners) {
      try {
        fn(r);
      } catch (e) {
        this.opts.log?.(`kmalu phone: revoke listener failed: ${(e as Error).message}`);
      }
    }
    return r;
  }

  /** Called after each revoke (open sessions of those devices and passkeys must close). Returns the unsubscribe. */
  onRevoke(fn: (r: Revoked) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private load(): DevicesFile {
    if (this.data) return this.data;
    let data: DevicesFile | undefined;
    if (existsSync(this.file)) {
      try {
        data = parse(readFileSync(this.file, "utf8"));
      } catch (e) {
        const aside = `${this.file}.bad-${this.now}`;
        renameSync(this.file, aside);
        this.opts.log?.(`kmalu phone: ${this.file} is broken (${(e as Error).message}). Kept it as ${aside}; pair the phones again.`);
      }
    }
    this.data = data ?? { v: 1, userId: randomBytes(32).toString("base64url"), passkeys: [], devices: [] };
    this.fresh = !data;
    return this.data;
  }

  private save() {
    this.fresh = false;
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

const b64u = /^[A-Za-z0-9_-]+$/;
const str = (v: unknown): v is string => typeof v === "string";
const strOrNull = (v: unknown) => v === null || str(v);

function parse(text: string): DevicesFile {
  const raw = JSON.parse(text) as Partial<DevicesFile>;
  if (!raw || raw.v !== 1) throw new Error("unknown version");
  if (!str(raw.userId) || !b64u.test(raw.userId)) throw new Error("bad userId");
  if (!Array.isArray(raw.passkeys) || !Array.isArray(raw.devices)) throw new Error("passkeys and devices must be lists");
  for (const p of raw.passkeys) {
    if (!p || !str(p.id) || !str(p.name) || !str(p.publicKey) || typeof p.alg !== "number" || typeof p.signCount !== "number" || !str(p.created) || !strOrNull(p.lastUsed)) {
      throw new Error("bad passkey entry");
    }
  }
  for (const x of raw.devices) {
    if (!x || !str(x.id) || !str(x.name) || !str(x.passkeyId) || !str(x.publicKey) || !str(x.created) || !strOrNull(x.lastUsed) || !str(x.expires)) {
      throw new Error("bad device entry");
    }
  }
  return { v: 1, userId: raw.userId, passkeys: raw.passkeys, devices: raw.devices };
}
