// The phone devices of a daemon: `.kmalu/devices.json` (docs/phone.md, contract section 2).
//
// A passkey is made once, when a phone pairs. A device key is a short-lived key of the phone app; it belongs to one
// passkey and has an expiry, and always has its passkey's name. Revoking a name removes its passkeys and devices; a
// passkey takes its devices with it. The file has mode 0600 and is written atomically (temp file + rename). Each change
// builds the new state, saves it, and only then uses it. It holds only public keys.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

export interface Passkey {
  /** Credential id, b64u. */
  id: string;
  name: string;
  /** SPKI DER, b64u. */
  publicKey: string;
  /** COSE algorithm: -7 (ES256). */
  alg: number;
  signCount: number;
  /** Only the local devices command can enable this. Absent in older files. */
  restart?: boolean;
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
  /** What the file holds (the last state that was saved). */
  private data?: DevicesFile;
  /** Made in memory, not saved yet: reading the list never makes the file. */
  private fresh = false;
  /** Revoked, but the save failed: refused at once, and left out of every later save until one works. */
  private held = { passkeys: new Map<string, Passkey>(), devices: new Map<string, Device>() };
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
    const v = this.view();
    if (this.fresh) this.commit(structuredClone(v));
    return v.userId;
  }

  /** A copy of the passkeys and devices. */
  list(): { passkeys: Passkey[]; devices: Device[] } {
    const d = this.view();
    return { passkeys: d.passkeys.map((p) => ({ ...p })), devices: d.devices.map((x) => ({ ...x })) };
  }

  device(id: string): Device | undefined {
    const x = this.view().devices.find((d) => d.id === id);
    return x && { ...x };
  }

  passkey(id: string): Passkey | undefined {
    const p = this.view().passkeys.find((k) => k.id === id);
    return p && { ...p };
  }

  /** True when a passkey or a device has this name. */
  hasName(name: string): boolean {
    const d = this.view();
    return d.passkeys.some((p) => p.name === name) || d.devices.some((x) => x.name === name);
  }

  /** Pairing: saves a new passkey and its first device. Throws when the passkey id, device id or name is known. */
  addPasskey(passkey: Passkey, device: Device): void {
    const next = structuredClone(this.view());
    if (next.passkeys.some((p) => p.id === passkey.id)) throw new Error("this passkey is paired already");
    if (device.passkeyId !== passkey.id) throw new Error("the device does not belong to this passkey");
    if (next.devices.some((x) => x.id === device.id)) throw new Error("device id in use");
    if (next.passkeys.some((p) => p.name === passkey.name) || next.devices.some((x) => x.name === passkey.name)) throw new Error(`the name '${passkey.name}' is in use`);
    const fresh = { ...passkey };
    delete fresh.restart;
    next.passkeys.push(fresh);
    next.devices.push({ ...device, name: passkey.name });
    this.commit(next);
  }

  /** Invalidate outstanding offers even if the owner disables and immediately re-enables access. */
  private revisions = new Map<string, number>();
  restartRevision(id: string) {
    return this.revisions.get(id) ?? 0;
  }

  setRestart(name: string, allow: boolean) {
    const next = structuredClone(this.view());
    const matches = next.passkeys.filter((p) => p.name === name);
    if (matches.length !== 1) throw new Error("expected exactly one paired passkey with that name");
    const p = matches[0]!;
    if (!allow && p.restart) this.revisions.set(p.id, this.restartRevision(p.id) + 1);
    if (allow) p.restart = true;
    else delete p.restart;
    try {
      this.commit(next);
    } catch (e) {
      // As with revoke, a failed removal still takes effect until the next save or process exit.
      if (allow) throw e;
      delete this.load().passkeys.find((k) => k.id === p.id)?.restart;
      throw new Error("could not save the permission removal. Retry before stopping the daemon");
    }
  }

  /**
   * A passkey login made a new device key: it replaces every device of that passkey. The device always takes the
   * passkey's name, so a revoke by the shown name removes both. Returns the new device and the removed ones.
   */
  replaceDevices(passkeyId: string, device: Device): { device: Device; removed: Device[] } {
    const next = structuredClone(this.view());
    const passkey = next.passkeys.find((p) => p.id === passkeyId);
    if (!passkey) throw new Error("unknown passkey");
    if (device.passkeyId !== passkeyId) throw new Error("the device does not belong to this passkey");
    if (next.devices.some((x) => x.id === device.id && x.passkeyId !== passkeyId)) throw new Error("device id in use");
    const removed = next.devices.filter((x) => x.passkeyId === passkeyId);
    const added = { ...device, name: passkey.name };
    next.devices = [...next.devices.filter((x) => x.passkeyId !== passkeyId), added];
    this.commit(next);
    return { device: { ...added }, removed };
  }

  /** Sets lastUsed to now on a device or a passkey (by id). False when neither is known. A failed save is logged. */
  touch(id: string): boolean {
    const next = structuredClone(this.view());
    const x = next.devices.find((v) => v.id === id) ?? next.passkeys.find((v) => v.id === id);
    if (!x) return false;
    x.lastUsed = this.iso();
    try {
      this.commit(next);
    } catch (e) {
      this.opts.log?.(`kmalu phone: could not save ${this.file}: ${(e as Error).message}`);
    }
    return true;
  }

  /**
   * After a good assertion: checks the new signature counter against the stored one now (other checks of the same
   * passkey may have finished first), then saves it with lastUsed. A counter must grow, unless the passkey always
   * says 0. False (nothing saved) when the counter is old, the passkey is gone or the save fails.
   */
  usePasskey(passkeyId: string, signCount: number): boolean {
    const next = structuredClone(this.view());
    const p = next.passkeys.find((k) => k.id === passkeyId);
    if (!p) return false;
    if (!(signCount > p.signCount || (signCount === 0 && p.signCount === 0))) {
      this.opts.log?.(`kmalu phone: passkey '${p.name}' sent an old signature counter (${signCount}, stored ${p.signCount}). Refused.`);
      return false;
    }
    p.signCount = signCount;
    p.lastUsed = this.iso();
    try {
      this.commit(next);
      return true;
    } catch (e) {
      this.opts.log?.(`kmalu phone: could not save ${this.file}: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Removes the passkeys and devices with this name, the devices of those passkeys and the passkeys of those devices.
   * Null when nothing has it. When the save fails, the listeners still run (open sessions close) and those entries
   * are refused until a save works; then it throws, and a second revoke tries the save again.
   */
  revoke(name: string): Revoked | null {
    const v = this.view();
    const parents = new Set(v.devices.filter((x) => x.name === name).map((x) => x.passkeyId));
    const passkeys = v.passkeys.filter((p) => p.name === name || parents.has(p.id));
    const gone = new Set(passkeys.map((p) => p.id));
    const devices = v.devices.filter((x) => x.name === name || gone.has(x.passkeyId));
    // A revoke of this name whose save failed before.
    const heldP = [...this.held.passkeys.values()].filter((p) => p.name === name);
    const heldIds = new Set(heldP.map((p) => p.id));
    const heldD = [...this.held.devices.values()].filter((x) => x.name === name || heldIds.has(x.passkeyId));
    if (!passkeys.length && !devices.length && !heldP.length && !heldD.length) return null;
    for (const p of passkeys) {
      this.revisions.delete(p.id);
      this.held.passkeys.set(p.id, p);
    }
    for (const x of devices) this.held.devices.set(x.id, x);
    let failed: Error | undefined;
    try {
      this.commit(structuredClone(this.view()));
    } catch (e) {
      failed = e as Error;
    }
    const r: Revoked = { name, passkeys: [...passkeys, ...heldP].map((p) => ({ ...p })), devices: [...devices, ...heldD].map((x) => ({ ...x })) };
    for (const fn of this.listeners) {
      try {
        fn(r);
      } catch (e) {
        this.opts.log?.(`kmalu phone: revoke listener failed: ${(e as Error).message}`);
      }
    }
    if (failed) {
      throw new Error(`could not save ${this.file} (${failed.message}). '${name}' is refused and its sessions are closed until a save works. Fix the problem and run the revoke again`);
    }
    return r;
  }

  /** Called after each revoke (open sessions of those devices and passkeys must close). Returns the unsubscribe. */
  onRevoke(fn: (r: Revoked) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The saved state without the held (revoked, not saved) entries. */
  private view(): DevicesFile {
    const d = this.load();
    const { passkeys, devices } = this.held;
    if (!passkeys.size && !devices.size) return d;
    return { ...d, passkeys: d.passkeys.filter((p) => !passkeys.has(p.id)), devices: d.devices.filter((x) => !devices.has(x.id)) };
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

  /** Saves `next` (made from `view()`), then makes it the state. On a failed save nothing changes, and it throws. */
  private commit(next: DevicesFile) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    this.data = next;
    this.fresh = false;
    this.held.passkeys.clear();
    this.held.devices.clear();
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
    if (p?.restart !== undefined && typeof p.restart !== "boolean") throw new Error("bad restart permission");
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
