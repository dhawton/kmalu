import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientMessage, DaemonMessage, RestartOffer } from "../daemon/protocol";
import type { Conn } from "../daemon/server";
import { selfSigned } from "../web/tls";
import { Devices } from "./devices";
import { PhoneAudit, type AuditEntry } from "./audit";
import { MAX_HANDSHAKES, MAX_SESSIONS, PhoneHub } from "./hub";
import { restartChallenge, b64u, FrameKey, HANDSHAKE_TIMEOUT_MS, lp, PASSKEY_H3_TIMEOUT_MS, pemChain, PhoneSession, sessionKeys, type TlsIdentity } from "./session";
import { certPin, deviceKey, pairTestPhone, TEST_ORIGIN, TEST_RP_ID, TestPhone } from "./testing";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function identity(curve: "prime256v1" | "secp384r1" = "prime256v1"): TlsIdentity {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: curve });
  return { chain: pemChain(selfSigned(privateKey, ["localhost"], Date.now())), key: privateKey };
}

async function until(fn: () => boolean, what = "condition") {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out: ${what}`);
}

function setup(opts: { launch?: () => void; approvals?: string[]; tls?: TlsIdentity } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kphone-"));
  dirs.push(dir);
  let now = Date.now();
  const devices = new Devices(join(dir, "devices.json"), { now: () => now });
  const got: ClientMessage[] = [];
  const entries: AuditEntry[] = [];
  const audit = new PhoneAudit(join(dir, "audit.jsonl"));
  audit.write = (entry) => entries.push(entry);
  const notices: string[] = [];
  const conns: Conn[] = [];
  const tls = opts.tls ?? identity();
  const hub = new PhoneHub({
    workspace: "demo",
    audit,
    restart: opts.launch && {
      status: () => "ready",
      impact: () => ({ agents: 1, busy: 0, tasks: 0, reviews: 0, questions: 0 }),
      launch: opts.launch,
    },
    devices,
    settings: () => ({ rp_id: TEST_RP_ID, app_origins: [TEST_ORIGIN], device_days: 30 }),
    tls: () => tls,
    bridge: {
      open: (c) => {
        conns.push(c);
        c.send({ type: "welcome", v: 1, workspace: "/w", profile: "demo", pid: 1, owner: "Alex" });
      },
      message: (c, m) => {
        got.push(m);
        if (opts.launch && m.type === "status") c.send({ type: "status", agents: [], questions: [] });
      },
      closed: (c) => conns.splice(conns.indexOf(c), 1),
    },
    needsPasskey: (m) => (m.type === "user_reply" && (opts.approvals ?? []).includes(m.re as string) ? { id: m.re as string, text: m.text as string, re: m.re as string } : null),
    notice: (t) => notices.push(t),
    log: () => {},
    now: () => now,
  });
  return { hub, devices, got, notices, conns, tls, entries, advance: (ms: number) => (now += ms) };
}

/** An in-memory transport to the hub. */
function link(hub: PhoneHub, viaPipe = false) {
  const out: Buffer[] = [];
  const state = { closed: false };
  const s = hub.accept({ send: (b) => out.push(Buffer.from(b)), close: () => (state.closed = true) }, viaPipe);
  return { s, out, state };
}

async function login(hub: PhoneHub, phone: TestPhone) {
  const l = link(hub);
  l.s.onBytes(phone.h1());
  expect(l.out.length).toBe(1);
  const h3 = phone.h3(l.out.shift()!);
  l.s.onBytes(h3);
  await until(() => l.out.length > 0 || l.state.closed, "handshake end");
  return l;
}

describe("sealed frames", () => {
  test("seal and open with implicit counters; tamper, replay and reorder fail", () => {
    const key = randomBytes(32);
    const tx = new FrameKey(key);
    const a = tx.seal(Buffer.from("one"));
    const b = tx.seal(Buffer.from("two"));
    expect(a.length).toBe(3 + 16);
    const rx = new FrameKey(key);
    expect(rx.open(a).toString()).toBe("one");
    expect(() => new FrameKey(key).open(b)).toThrow(); // out of order
    const replay = new FrameKey(key);
    replay.open(a);
    expect(() => replay.open(a)).toThrow(); // replayed
    const bad = Buffer.from(b);
    bad[0]! ^= 1;
    expect(() => rx.open(bad)).toThrow(); // tampered
  });

  test("lp and the key split follow the contract", () => {
    expect(lp("ab", Buffer.from([1]))).toEqual(Buffer.from([0, 0, 0, 2, 0x61, 0x62, 0, 0, 0, 1, 1]));
    const { kPD, kDP } = sessionKeys(Buffer.alloc(48, 1), Buffer.alloc(48, 2));
    expect(kPD.length).toBe(32);
    expect(kDP.length).toBe(32);
    expect(kPD.equals(kDP)).toBe(false);
  });
});

describe("phone handshake", () => {
  for (const curve of ["prime256v1", "secp384r1"] as const) {
    test(`device key login opens a sealed session (TLS key ${curve})`, async () => {
      const { hub, devices, notices, conns, tls } = setup({ tls: identity(curve) });
      const { device } = pairTestPhone(devices);
      const phone = new TestPhone({ workspace: "demo", device, certPin: certPin(new X509Certificate(tls.chain[0]!)) });
      const l = await login(hub, phone);
      expect(phone.open(l.out.shift()!)).toMatchObject({ type: "phone_welcome", deviceId: device.id, workspace: "demo" });
      expect(phone.open(l.out.shift()!)).toMatchObject({ type: "welcome" });
      expect(notices).toEqual(["Phone 'phone1' connected (LAN)"]);
      expect(conns).toHaveLength(1);
      expect(devices.device(device.id)!.lastUsed).not.toBeNull();
      l.s.close();
      expect(notices.at(-1)).toBe("Phone 'phone1' disconnected (LAN)");
      expect(conns).toHaveLength(0);
    });
  }

  test("passkey login replaces the device key; the old key then gets unknown_device", async () => {
    const { hub, devices } = setup();
    const { passkey, device } = pairTestPhone(devices);
    devices.setRestart("phone1", true);
    const phone = new TestPhone({ workspace: "demo", passkey, name: "phone1" });
    const l = await login(hub, phone);
    const welcome = phone.open(l.out.shift()!);
    expect(welcome.type).toBe("phone_welcome");
    expect(welcome.deviceId).not.toBe(device.id);
    const saved = devices.device(welcome.deviceId as string)!;
    expect(saved.publicKey).toBe(phone.newDevice!.publicKey);
    expect(devices.passkey(passkey.id)!.signCount).toBe(1);
    expect(devices.passkey(passkey.id)!.restart).toBe(true);
    expect(devices.device(device.id)).toBeUndefined();

    const old = new TestPhone({ workspace: "demo", device });
    const l2 = link(hub);
    l2.s.onBytes(old.h1());
    expect(JSON.parse(l2.out[0]!.toString())).toEqual({ t: "err", reason: "unknown_device" });
    expect(l2.state.closed).toBe(true);

    // The new device key works.
    const again = await login(hub, new TestPhone({ workspace: "demo", device: { id: saved.id, key: phone.newDevice!.key } }));
    expect(again.state.closed).toBe(false);
  });

  test("the new device key takes the passkey's name; a bad name closes the session", async () => {
    const { hub, devices } = setup();
    const { passkey } = pairTestPhone(devices, "phone1");
    pairTestPhone(devices, "tablet");
    // Another phone's name: the device still gets the passkey's own name, so revoking "phone1" removes both.
    const phone = new TestPhone({ workspace: "demo", passkey, name: "tablet" });
    const l = await login(hub, phone);
    const welcome = phone.open(l.out.shift()!);
    expect(devices.device(welcome.deviceId as string)!.name).toBe("phone1");
    expect(devices.list().devices.filter((d) => d.name === "tablet")).toHaveLength(1);
    // Escape codes and long names are refused like at pairing.
    for (const name of ["\u001b[31mred", "x".repeat(33), "-dash"]) {
      const bad = await login(hub, new TestPhone({ workspace: "demo", passkey, name }));
      expect(bad.state.closed).toBe(true);
    }
    const r = devices.revoke("phone1")!;
    expect(r.passkeys.map((p) => p.id)).toEqual([passkey.id]);
    expect(devices.list().devices.map((d) => d.name)).toEqual(["tablet"]);
  });

  test("a session ends when its device key expires", async () => {
    const { hub, devices, notices } = setup();
    const { device } = pairTestPhone(devices, "phone1", 60 / 86_400_000, Date.now()); // the key lives 60 ms
    const l = await login(hub, new TestPhone({ workspace: "demo", device }));
    expect(l.state.closed).toBe(false);
    await until(() => l.state.closed, "closed at expiry");
    expect(notices.at(-1)).toBe("Phone 'phone1' disconnected (LAN)");
  });

  test("the handshake has 10 s; a passkey H3 gets 60 s after H2", async () => {
    expect(HANDSHAKE_TIMEOUT_MS).toBe(10_000);
    expect(PASSKEY_H3_TIMEOUT_MS).toBe(60_000);
    const { hub, devices } = setup();
    const { device, passkey } = pairTestPhone(devices);
    const start = (phone?: TestPhone) => {
      const state = { closed: false, out: [] as Buffer[] };
      const s = new PhoneSession(hub, { send: (b) => state.out.push(Buffer.from(b)), close: () => (state.closed = true) }, { viaPipe: false, handshakeMs: 40, passkeyMs: 200 });
      if (phone) s.onBytes(phone.h1());
      return state;
    };
    const silent = start();
    const byDevice = start(new TestPhone({ workspace: "demo", device }));
    const byPasskey = start(new TestPhone({ workspace: "demo", passkey }));
    expect(byDevice.out).toHaveLength(1);
    expect(byPasskey.out).toHaveLength(1);
    await Bun.sleep(100);
    // No H1, or a device key with no H3: closed at 40 ms. The passkey phone still has time.
    expect(silent.closed).toBe(true);
    expect(byDevice.closed).toBe(true);
    expect(byPasskey.closed).toBe(false);
    await until(() => byPasskey.closed, "passkey H3 timeout");
  });

  test("at most 4 sessions in the handshake at once; open sessions do not count", async () => {
    const { hub, devices } = setup();
    const { device } = pairTestPhone(devices);
    const open = await login(hub, new TestPhone({ workspace: "demo", device }));
    const idle = Array.from({ length: MAX_HANDSHAKES }, () => link(hub));
    const extra = link(hub);
    await Bun.sleep(1);
    expect(JSON.parse(extra.out[0]!.toString())).toEqual({ t: "err", reason: "busy" });
    expect(extra.state.closed).toBe(true);
    expect(idle.every((l) => !l.state.closed && !l.out.length)).toBe(true);
    // One idle socket goes: the next phone gets in and logs in.
    idle[0]!.s.close();
    const next = await login(hub, new TestPhone({ workspace: "demo", device }));
    expect(next.state.closed).toBe(false);
    expect(open.state.closed).toBe(false);
  });

  test("a passkey assertion with a wrong origin, without UV or with an old counter gets bad_signature", async () => {
    const { hub, devices } = setup();
    const { passkey } = pairTestPhone(devices);
    passkey.uv = false;
    let l = await login(hub, new TestPhone({ workspace: "demo", passkey }));
    expect(JSON.parse(l.out[0]!.toString())).toEqual({ t: "err", reason: "bad_signature" });
    passkey.uv = true;
    const phone = new TestPhone({ workspace: "demo", passkey });
    const orig = passkey.assert.bind(passkey);
    passkey.assert = (c) => orig(c, { origin: "https://evil.example" });
    l = await login(hub, phone);
    expect(JSON.parse(l.out[0]!.toString())).toEqual({ t: "err", reason: "bad_signature" });
    passkey.assert = orig;
    expect((await login(hub, new TestPhone({ workspace: "demo", passkey }))).state.closed).toBe(false);
    passkey.signCount = 1; // goes back
    l = await login(hub, new TestPhone({ workspace: "demo", passkey }));
    expect(JSON.parse(l.out[0]!.toString())).toEqual({ t: "err", reason: "bad_signature" });
  });

  test("an expired device gets device_expired; an unknown passkey gets revoked", () => {
    const { hub, devices, advance } = setup();
    const { device } = pairTestPhone(devices, "phone1", 30);
    advance(31 * 86_400_000);
    const l = link(hub);
    l.s.onBytes(new TestPhone({ workspace: "demo", device }).h1());
    expect(JSON.parse(l.out[0]!.toString())).toEqual({ t: "err", reason: "device_expired" });
    expect(l.state.closed).toBe(true);
    const l2 = link(hub);
    l2.s.onBytes(new TestPhone({ workspace: "demo", passkey: pairTestPhone(setup().devices).passkey }).h1());
    expect(JSON.parse(l2.out[0]!.toString())).toEqual({ t: "err", reason: "revoked" });
  });

  test("a wrong device signature gets bad_signature", async () => {
    const { hub, devices } = setup();
    const { device } = pairTestPhone(devices);
    const l = await login(hub, new TestPhone({ workspace: "demo", device: { id: device.id, key: deviceKey().key } }));
    expect(JSON.parse(l.out[0]!.toString())).toEqual({ t: "err", reason: "bad_signature" });
    expect(l.state.closed).toBe(true);
  });

  test("the phone refuses an H2 with a wrong certificate signature, workspace or pin", () => {
    const { hub, devices, tls } = setup();
    const { device } = pairTestPhone(devices);
    const h2 = (phone: TestPhone) => {
      const l = link(hub);
      l.s.onBytes(phone.h1());
      return JSON.parse(l.out[0]!.toString());
    };
    const phone = new TestPhone({ workspace: "demo", device });
    const m = h2(phone);
    const sig = Buffer.from(m.sig, "base64url");
    sig[sig.length - 1]! ^= 1;
    expect(() => phone.h3(Buffer.from(JSON.stringify({ ...m, sig: b64u(sig) })))).toThrow("bad H2 signature");
    // Signed by another key than the leaf's.
    const other = new TestPhone({ workspace: "demo", device });
    const m2 = h2(other);
    expect(() => other.h3(Buffer.from(JSON.stringify({ ...m2, chain: identity().chain.map(b64u) })))).toThrow("bad H2 signature");
    expect(() => new TestPhone({ workspace: "other", device }).h3(Buffer.from(JSON.stringify(h2(new TestPhone({ workspace: "demo", device })))))).toThrow();
    const pinned = new TestPhone({ workspace: "demo", device, certPin: "AAAA" });
    expect(() => pinned.h3(Buffer.from(JSON.stringify(h2(pinned))))).toThrow("pin mismatch");
    expect(tls.chain.length).toBe(1);
  });

  test("wrong order, bad JSON, a tampered and a replayed frame close the session", async () => {
    const { hub, devices, notices, got } = setup();
    const { device } = pairTestPhone(devices);
    // H3 first
    let l = link(hub);
    l.s.onBytes(Buffer.from(JSON.stringify({ t: "h3", sig: "AA" })));
    expect(l.state.closed).toBe(true);
    expect(l.out).toEqual([]);
    // H1 twice
    const p = new TestPhone({ workspace: "demo", device });
    l = link(hub);
    const h1 = p.h1();
    l.s.onBytes(h1);
    l.s.onBytes(h1);
    expect(l.state.closed).toBe(true);
    // not JSON
    l = link(hub);
    l.s.onBytes(Buffer.from("nope"));
    expect(l.state.closed).toBe(true);

    // tampered
    let phone = new TestPhone({ workspace: "demo", device });
    l = await login(hub, phone);
    const frame = phone.seal({ type: "status" });
    frame[0]! ^= 1;
    l.s.onBytes(frame);
    expect(l.state.closed).toBe(true);
    expect(notices.at(-1)).toBe("Phone 'phone1' disconnected (LAN)");

    // replayed
    phone = new TestPhone({ workspace: "demo", device });
    l = await login(hub, phone);
    const one = phone.seal({ type: "status" });
    l.s.onBytes(one);
    l.s.onBytes(one);
    expect(l.state.closed).toBe(true);
    await Bun.sleep(10);
    expect(got).toEqual([]); // the session closed before its queue ran
  });

  test("busy when too many sessions are open", async () => {
    const { hub, devices } = setup();
    const { device } = pairTestPhone(devices);
    for (let i = 0; i < MAX_SESSIONS; i++) await login(hub, new TestPhone({ workspace: "demo", device }));
    const l = link(hub);
    l.s.onBytes(new TestPhone({ workspace: "demo", device }).h1());
    expect(JSON.parse(l.out[0]!.toString())).toEqual({ t: "err", reason: "busy" });
  });
});

describe("phone session messages", () => {
  async function open(approvals: string[] = []) {
    const ctx = setup({ approvals });
    const { passkey, device } = pairTestPhone(ctx.devices);
    const phone = new TestPhone({ workspace: "demo", device, passkey: undefined });
    const l = await login(ctx.hub, phone);
    for (const f of l.out.splice(0)) phone.open(f); // phone_welcome, welcome
    const send = (m: unknown) => l.s.onBytes(phone.seal(m));
    const replies = () => l.out.splice(0).map((f) => phone.open(f) as unknown as DaemonMessage);
    // Approvals sign with the passkey of the device.
    const signer = new TestPhone({ workspace: "demo", passkey });
    signer.th3 = phone.th3;
    return { ...ctx, l, send, replies, approve: (id: string, text: string) => signer.approve(id, text), passkey };
  }

  test("only the web set plus history_before passes; fields are checked", async () => {
    const { send, got, replies } = await open();
    send({ type: "status" });
    send({ type: "history_before", agent: "orch", before: "2026-01-01T00:00:00.000Z", limit: 50 });
    send({ type: "shutdown" });
    send({ type: "web_login" });
    send({ type: "tool_call", id: "1", name: "x", arguments: {} });
    // The web page may ask for worker history and the insights, a phone may not.
    send({ type: "workers" });
    send({ type: "worker", key: "a" });
    send({ type: "worker_history", key: "a" });
    for (const type of ["limits", "burn", "machine"] as const) send({ type });
    send({ type: "history_before", agent: "orch" });
    await Bun.sleep(20);
    expect(got.map((m) => m.type)).toEqual(["status", "history_before"]);
    const r = replies();
    expect(r.filter((m) => m.type === "error").map((m) => (m as { message: string }).message)).toEqual([
      ...Array(9).fill("not allowed from a phone"), "before must be a string",
    ]);
  });

  test("an approval needs the passkey; with it the reply goes on without the assertion", async () => {
    const { send, got, replies, approve, devices, passkey } = await open(["perm-1"]);
    send({ type: "user_reply", re: "perm-1", text: "yes" });
    await Bun.sleep(20);
    expect(got).toEqual([]);
    expect(replies()).toEqual([{ type: "error", re: "perm-1", message: "approval_needs_passkey" }]);
    // signed for another text
    send({ type: "user_reply", re: "perm-1", text: "yes", webauthn: approve("perm-1", "no") });
    await Bun.sleep(20);
    expect(got).toEqual([]);
    expect(replies()).toEqual([{ type: "error", re: "perm-1", message: "approval_needs_passkey" }]);
    send({ type: "user_reply", re: "perm-1", text: "yes", webauthn: approve("perm-1", "yes") });
    await until(() => got.length === 1, "approval passes");
    expect(got[0]).toEqual({ type: "user_reply", re: "perm-1", text: "yes" });
    expect(devices.passkey(passkey.id)!.signCount).toBe(passkey.signCount);
    // A plain question needs no passkey.
    send({ type: "user_reply", re: "q-2", text: "later" });
    await until(() => got.length === 2, "question passes");
    // grant_confirm always needs it.
    send({ type: "grant_confirm", id: "g1" });
    await Bun.sleep(20);
    expect(replies()).toEqual([{ type: "error", re: "g1", message: "approval_needs_passkey" }]);
    send({ type: "grant_confirm", id: "g1", webauthn: approve("g1", "") });
    await until(() => got.length === 3, "grant_confirm passes");
  });

  test("repeated restart denials are audited once per action per 30 seconds", async () => {
    const { hub, devices, entries, advance } = setup();
    const { device } = pairTestPhone(devices);
    const phone = new TestPhone({ workspace: "demo", device });
    const l = await login(hub, phone);
    const deny = async () => {
      const n = l.out.length;
      for (const type of ["restart_prepare", "restart_confirm"]) l.s.onBytes(phone.seal({ type, workspace: "demo" }));
      await until(() => l.out.length === n + 2);
      return entries.filter(e => e.outcome === "restart_denied").length;
    };
    expect(await deny()).toBe(2);
    advance(29_999);
    expect(await deny()).toBe(2);
    advance(1);
    expect(await deny()).toBe(4);
    hub.stop();
  });

  test("a restart offer expires before or during a passkey check", async () => {
    let calls = 0;
    const { hub, devices, entries, advance } = setup({ launch: () => calls++ });
    const { device, passkey } = pairTestPhone(devices);
    devices.setRestart("phone1", true);
    const workspace = "demo";
    const phone = new TestPhone({ workspace, device });
    const l = await login(hub, phone);
    const next = async () => {
      await until(() => l.out.length > 0);
      return phone.open(l.out.shift()!);
    };
    await next();
    await next();
    l.s.onBytes(phone.seal({ type: "status", restart: true }));
    await next();
    for (const during of [false, true]) {
      l.s.onBytes(phone.seal({ type: "restart_prepare", workspace }));
      const offer = await next() as unknown as RestartOffer;
      const webauthn = passkey.assert(restartChallenge(phone.th3!, offer));
      if (!during) advance(60_000);
      l.s.onBytes(phone.seal({ type: "restart_confirm", workspace, id: offer.id, webauthn }));
      await Promise.resolve();
      if (during) advance(60_000);
      expect(await next()).toMatchObject({ type: "error", message: "restart_expired" });
    }
    expect(calls).toBe(0);
    expect(devices.passkey(passkey.id)?.signCount).toBe(0);
    expect(entries.filter(e => e.outcome === "restart_expired").map(e => e.passkey)).toEqual([false, true]);
    hub.stop();
  });

  test("revoking the device closes its session at once", async () => {
    const { devices, l, notices, replies } = await open();
    devices.revoke("phone1");
    expect(l.state.closed).toBe(true);
    expect(replies()).toEqual([{ type: "error", message: "revoked" }]);
    expect(notices.at(-1)).toBe("Phone 'phone1' disconnected (LAN)");
  });
});
