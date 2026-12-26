import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Devices, isExpired, newDeviceId, type Device, type Passkey } from "./devices";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kmalu-devices-"));
  file = join(dir, "devices.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const T0 = Date.parse("2026-12-26T10:00:00Z");

function passkey(id: string, name: string): Passkey {
  return { id, name, publicKey: "spki", alg: -7, signCount: 0, created: new Date(T0).toISOString(), lastUsed: null };
}

function device(passkeyId: string, name: string, days = 30): Device {
  return { id: newDeviceId(), name, passkeyId, publicKey: "dev", created: new Date(T0).toISOString(), lastUsed: null, expires: new Date(T0 + days * 86_400_000).toISOString() };
}

describe("devices.json", () => {
  test("makes userId once, with mode 0600", () => {
    const a = new Devices(file);
    const id = a.userId;
    expect(Buffer.from(id, "base64url").length).toBe(32);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new Devices(file).userId).toBe(id);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    expect(raw).toEqual({ v: 1, userId: id, passkeys: [], devices: [] });
  });

  test("adds, finds, touches and counts", () => {
    let now = T0;
    const d = new Devices(file, { now: () => now });
    const dev = device("cred1", "phone1");
    d.addPasskey(passkey("cred1", "phone1"), dev);
    expect(() => d.addPasskey(passkey("cred1", "phone1"), device("cred1", "phone1"))).toThrow();
    expect(d.passkey("cred1")?.name).toBe("phone1");
    expect(d.device(dev.id)?.passkeyId).toBe("cred1");
    now += 1000;
    expect(d.touch(dev.id)).toBe(true);
    expect(d.touch("nope")).toBe(false);
    expect(d.usePasskey("cred1", 7)).toBe(true);
    const again = new Devices(file);
    expect(again.device(dev.id)?.lastUsed).toBe(new Date(T0 + 1000).toISOString());
    expect(again.passkey("cred1")?.signCount).toBe(7);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a passkey login replaces that passkey's devices only", () => {
    const d = new Devices(file);
    const a = device("cred1", "phone1");
    const b = device("cred2", "tablet");
    d.addPasskey(passkey("cred1", "phone1"), a);
    d.addPasskey(passkey("cred2", "tablet"), b);
    const c = device("cred1", "phone1");
    expect(d.replaceDevices("cred1", c).removed.map((x) => x.id)).toEqual([a.id]);
    expect(d.list().devices.map((x) => x.id).sort()).toEqual([b.id, c.id].sort());
  });

  test("revoke takes the passkey's devices and calls the listeners", () => {
    const d = new Devices(file);
    const a = device("cred1", "phone1");
    const b = device("cred2", "tablet");
    d.addPasskey(passkey("cred1", "phone1"), a);
    d.addPasskey(passkey("cred2", "tablet"), b);
    // a new device key always takes its passkey's name
    expect(d.replaceDevices("cred1", { ...device("cred1", "other"), id: "dev-x" }).device.name).toBe("phone1");
    const seen: string[] = [];
    const off = d.onRevoke((r) => seen.push(...r.devices.map((x) => x.id), ...r.passkeys.map((p) => p.id)));
    const r = d.revoke("phone1");
    expect(r?.passkeys.map((p) => p.id)).toEqual(["cred1"]);
    expect(seen.sort()).toEqual(["cred1", "dev-x"]);
    expect(new Devices(file).list()).toEqual({ passkeys: [passkey("cred2", "tablet")], devices: [b] });
    expect(d.revoke("phone1")).toBeNull();
    off();
    d.revoke("tablet");
    expect(seen.length).toBe(2);
  });

  test("a revoke by a device's name takes its passkey too (older files where the names differ)", () => {
    const a = device("cred1", "other");
    writeFileSync(file, JSON.stringify({ v: 1, userId: "dXNlcg", passkeys: [passkey("cred1", "phone1"), passkey("cred2", "tablet")], devices: [a] }), { mode: 0o600 });
    const d = new Devices(file);
    const r = d.revoke("other")!;
    expect(r.passkeys.map((p) => p.id)).toEqual(["cred1"]);
    expect(r.devices.map((x) => x.id)).toEqual([a.id]);
    expect(new Devices(file).list().passkeys.map((p) => p.id)).toEqual(["cred2"]);
  });

  test("names are unique when a passkey is added", () => {
    const d = new Devices(file);
    d.addPasskey(passkey("cred1", "phone1"), device("cred1", "phone1"));
    expect(() => d.addPasskey(passkey("cred2", "phone1"), device("cred2", "phone1"))).toThrow("in use");
  });

  test("the signature counter must grow, checked when it is saved; all-zero passkeys work", () => {
    const d = new Devices(file);
    d.addPasskey(passkey("cred1", "phone1"), device("cred1", "phone1"));
    expect(d.usePasskey("cred1", 0)).toBe(true); // a passkey that always says 0
    expect(d.usePasskey("cred1", 0)).toBe(true);
    // Two checks ran against counter 0 and end out of order: 6 is saved first, then 5 is too old.
    expect(d.usePasskey("cred1", 6)).toBe(true);
    expect(d.usePasskey("cred1", 5)).toBe(false);
    expect(d.usePasskey("cred1", 6)).toBe(false);
    expect(d.usePasskey("cred1", 0)).toBe(false);
    expect(new Devices(file).passkey("cred1")!.signCount).toBe(6);
    expect(d.usePasskey("nope", 9)).toBe(false);
  });

  test("a failed save changes nothing; a failed revoke still refuses the device until a save works", () => {
    const logs: string[] = [];
    const d = new Devices(file, { log: (l) => logs.push(l) });
    const a = device("cred1", "phone1");
    d.addPasskey(passkey("cred1", "phone1"), a);
    const before = readFileSync(file, "utf8");
    chmodSync(dir, 0o500); // no new files: the temp file cannot be written
    try {
      expect(() => d.addPasskey(passkey("cred2", "tablet"), device("cred2", "tablet"))).toThrow();
      expect(d.passkey("cred2")).toBeUndefined();
      expect(d.usePasskey("cred1", 3)).toBe(false);
      expect(d.passkey("cred1")!.signCount).toBe(0);

      const seen: string[] = [];
      d.onRevoke((r) => seen.push(...r.devices.map((x) => x.id)));
      expect(() => d.revoke("phone1")).toThrow("is refused and its sessions are closed until a save works");
      expect(seen).toEqual([a.id]); // sessions close anyway
      expect(d.device(a.id)).toBeUndefined();
      expect(d.passkey("cred1")).toBeUndefined();
      expect(d.hasName("phone1")).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(before);
      // A second try finds it again.
      expect(() => d.revoke("phone1")).toThrow("until a save works");
    } finally {
      chmodSync(dir, 0o700);
    }
    const r = d.revoke("phone1")!;
    expect(r.passkeys.map((p) => p.id)).toEqual(["cred1"]);
    expect(new Devices(file).list()).toEqual({ passkeys: [], devices: [] });
    expect(readdirSync(dir)).toEqual(["devices.json"]);
  });

  test("writes atomically: no temp file stays", () => {
    const d = new Devices(file);
    d.addPasskey(passkey("cred1", "phone1"), device("cred1", "phone1"));
    expect(readdirSync(dir)).toEqual(["devices.json"]);
  });

  test("a broken file is kept aside", () => {
    writeFileSync(file, "{not json", { mode: 0o600 });
    const lines: string[] = [];
    const d = new Devices(file, { log: (l) => lines.push(l) });
    expect(d.list().passkeys).toEqual([]);
    expect(lines[0]).toContain("is broken");
    expect(readdirSync(dir).some((f) => f.startsWith("devices.json.bad-"))).toBe(true);
  });

  test("isExpired", () => {
    expect(isExpired({ expires: new Date(T0).toISOString() }, T0)).toBe(true);
    expect(isExpired({ expires: new Date(T0 + 1).toISOString() }, T0)).toBe(false);
    expect(isExpired({ expires: "junk" }, T0)).toBe(true);
  });
});
