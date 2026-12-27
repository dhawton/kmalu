import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { ConfigError } from "../config";
import { check } from "../check";
import { Daemon } from "../daemon/daemon";
import { FakeAgents } from "../daemon/fake-agents";
import { cliClient } from "../daemon/command";
import type { DaemonMessage } from "../daemon/protocol";
import { makeConfig } from "../testing/config";
import { devicesMain, pairMain } from "./command";
import { holdLock } from "../bus";
import { Devices } from "./devices";
import { pairTestPhone } from "./testing";
import { deviceKeyPair, FakeAuthenticator, FLAG_AT, FLAG_UP } from "./fake-authenticator";
import { CODE_TTL_MS, coseToSpki, MAX_WRONG, MAX_WRONG_PER_ADDRESS, MAX_WRONG_TOTAL, normalizeCode, WRONG_WINDOW_MS, pairUrl, Pairing, showCode, type PairContext } from "./pair";

const RP = "relay.example.com";
const ORIGIN = "android:apk-key-hash:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PHONE = { enabled: true, restart: false, rp_id: RP, app_origins: [ORIGIN], device_days: 30 };
const CTX: PairContext = { viaPipe: false, host: "kmalu.lan.example.com:3860", certPin: "pin" };

const dirs: string[] = [];
const daemons: Daemon[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "kpair-")));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(now = () => Date.now()) {
  const dir = tmp();
  const devices = new Devices(join(dir, "devices.json"), { now });
  const added: string[] = [];
  const pairing = new Pairing({ config: PHONE, devices, workspace: "demo", now, added: (n) => added.push(n), pipeId: () => "pipe-1" });
  return { dir, devices, pairing, added };
}

type Body = Record<string, any>;

async function startPairing(pairing: Pairing, name = "phone1") {
  const { code } = pairing.newCode(name);
  const r = await pairing.start({ code: showCode(code).toLowerCase(), name: "ignored" }, CTX);
  expect(r.status).toBe(200);
  return r.body as Body;
}

describe("[phone] config", () => {
  const problems = (phone: unknown) => {
    try {
      makeConfig({ providers: ["openai"], phone });
    } catch (e) {
      return (e as ConfigError).problems.join("\n");
    }
    return "";
  };

  test("off by default; enabled needs rp_id and app origins", () => {
    expect(makeConfig({ providers: ["openai"] }).workspace.phone).toEqual({ enabled: false, restart: false, app_origins: [], device_days: 30 });
    expect(makeConfig({ providers: ["openai"], phone: PHONE }).workspace.phone).toEqual(PHONE);
    expect(problems({ enabled: true, app_origins: [ORIGIN] })).toContain("phone.rp_id: enabled needs rp_id");
    expect(problems({ enabled: true, rp_id: RP })).toContain("phone.app_origins: enabled needs at least one entry");
    expect(problems({ enabled: false })).toBe("");
  });

  test("origins must be an app key hash, never a web origin", () => {
    expect(problems({ ...PHONE, app_origins: [ORIGIN] })).toBe("");
    for (const bad of ["https://app.example.com", "http://app.example.com", "android:apk-key-hash:", "app", "https://app.example.com/path"]) {
      expect(problems({ ...PHONE, app_origins: [bad] })).toContain("phone.app_origins.0");
    }
    expect(problems({ ...PHONE, rp_id: "*.example.com" })).toContain("phone.rp_id");
    expect(problems({ ...PHONE, restart: "yes" })).toContain("phone.restart");
    expect(problems({ ...PHONE, device_days: 0 })).toContain("phone.device_days");
  });

  test("kmalu check reports it and needs a LAN listener", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "AGENTS.md"), "x\n");
    const phone = `[phone]\nenabled = true\nrp_id = "${RP}"\napp_origins = ["${ORIGIN}"]\n`;
    writeFileSync(join(dir, "kmalu.toml"), `name = "demo"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n${phone}`);
    let r = await check(dir);
    expect(r.problems).toContain("phone: pairing needs a LAN listener in [web] listen (with allow)");
    writeFileSync(join(dir, "kmalu.toml"), `name = "demo"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n[web]\nlisten = "0.0.0.0:0"\nallow = ["192.168.1.0/24"]\n${phone}`);
    r = await check(dir);
    expect(r.problems.filter((p) => p.startsWith("phone"))).toEqual([]);
    expect(r.notes).toContain(`phone: rp_id ${RP}, app origins: ${ORIGIN}, device keys last 30 days`);
    expect(r.notes).toContain("phone: no phone paired yet (kmalu pair)");
  });
});

describe("pairing codes", () => {
  test("8 Crockford characters, shown as XXXX-XXXX; typing is forgiving", () => {
    const { pairing } = setup();
    const { code, name } = pairing.newCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(name).toBe("phone1");
    expect(showCode("ABCD1234")).toBe("ABCD-1234");
    expect(normalizeCode(" abcd-o1il ")).toBe("ABCD0111");
    expect(pairUrl("kmalu.lan.example.com:3860", "ABCD1234", "phone1")).toBe("kmalu-remote://pair?host=kmalu.lan.example.com:3860&code=ABCD1234&name=phone1");
  });

  test("5 wrong codes kill the code; one address cannot do it alone", async () => {
    let now = Date.parse("2026-12-26T10:00:00Z");
    const { pairing } = setup(() => now);
    const from = (address: string) => ({ ...CTX, address });
    let { code } = pairing.newCode();
    // One address: after 3 wrong codes it is refused, even with the right code, and its tries no longer count.
    for (let i = 0; i < MAX_WRONG + 2; i++) expect((await pairing.start({ code: "00000000", name: "x" }, from("10.0.0.9"))).body).toEqual({ error: "bad_code" });
    expect((await pairing.start({ code, name: "x" }, from("10.0.0.9"))).body).toEqual({ error: "bad_code" });
    // The phone, on its own address, still pairs.
    expect((await pairing.start({ code, name: "x" }, from("10.0.0.5"))).status).toBe(200);

    // Two addresses together reach 5: the code is dead.
    ({ code } = pairing.newCode());
    for (let i = 0; i < MAX_WRONG_PER_ADDRESS; i++) await pairing.start({ code: "00000000", name: "x" }, from("10.0.0.7"));
    for (let i = 0; i < MAX_WRONG - MAX_WRONG_PER_ADDRESS; i++) await pairing.start({ code: "00000000", name: "x" }, from("10.0.0.8"));
    expect(await pairing.start({ code, name: "x" }, from("10.0.0.5"))).toEqual({ status: 403, body: { error: "code_used" } });

    // All addresses together: after MAX_WRONG_TOTAL wrong codes in the window, every start is refused.
    for (let i = 0; i < MAX_WRONG_TOTAL; i++) await pairing.start({ code: "00000000", name: "x" }, from(`10.0.1.${i}`));
    ({ code } = pairing.newCode());
    expect((await pairing.start({ code, name: "x" }, from("10.0.0.5"))).body).toEqual({ error: "bad_code" });
    now += WRONG_WINDOW_MS;
    ({ code } = pairing.newCode());
    expect((await pairing.start({ code: "00000000", name: "x" }, from("10.0.0.9"))).body).toEqual({ error: "bad_code" });
    expect((await pairing.start({ code, name: "x" }, from("10.0.0.5"))).status).toBe(200);
  });

  test("valid 10 minutes, once; a new code replaces the old one", async () => {
    let now = Date.parse("2026-12-26T10:00:00Z");
    const { pairing } = setup(() => now);
    const old = pairing.newCode().code;
    const { code } = pairing.newCode();
    expect((await pairing.start({ code: old, name: "x" }, CTX)).body).toEqual({ error: "code_used" });
    now += CODE_TTL_MS;
    expect((await pairing.start({ code, name: "x" }, CTX)).body).toEqual({ error: "expired" });
    const fresh = pairing.newCode().code;
    expect((await pairing.start({ code: fresh, name: "x" }, CTX)).status).toBe(200);
    expect((await pairing.start({ code: fresh, name: "x" }, CTX)).body).toEqual({ error: "code_used" });
  });

  test("names: --name wins, a taken name is refused, the phone's name is used otherwise", async () => {
    const { pairing, devices } = setup();
    const auth = new FakeAuthenticator();
    devices.addPasskey(
      { id: auth.id, name: "phone1", publicKey: auth.spki, alg: -7, signCount: 0, created: "2026-12-26T10:00:00.000Z", lastUsed: null },
      { id: "d1", name: "phone1", passkeyId: auth.id, publicKey: "x", created: "2026-12-26T10:00:00.000Z", lastUsed: null, expires: "2027-01-25T10:00:00.000Z" },
    );
    expect(() => pairing.newCode("phone1")).toThrow("is paired already");
    expect(() => pairing.newCode("bad name")).toThrow("a name has");
    expect(pairing.newCode().name).toBe("phone2");
    const { code } = pairing.newCode();
    const r = await pairing.start({ code, name: "tablet" }, CTX);
    expect(r.status).toBe(200);
    // the start options name the daemon's passkeys so the phone does not register twice
    expect((r.body as Body).options.excludeCredentials).toEqual([{ type: "public-key", id: auth.id }]);
  });

  test("a request through the relay pipe is refused", async () => {
    const { pairing } = setup();
    const { code } = pairing.newCode();
    expect((await pairing.start({ code, name: "x" }, { ...CTX, viaPipe: true })).status).toBe(403);
    expect((await pairing.finish({ pairing: "x" }, { ...CTX, viaPipe: true })).status).toBe(403);
    // the code is still good on the LAN
    expect((await pairing.start({ code, name: "x" }, CTX)).status).toBe(200);
  });
});

describe("pairing start and finish", () => {
  test("the start options follow the contract", async () => {
    const { pairing, devices } = setup();
    const { pairing: id, options } = await startPairing(pairing);
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(options).toEqual({
      challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      rp: { id: RP, name: "kmalu" },
      user: { id: devices.userId, name: "demo", displayName: "kmalu demo" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      timeout: 300000,
      excludeCredentials: [],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
    });
  });

  test("a full run saves the passkey and the device key", async () => {
    const now = Date.parse("2026-12-26T10:00:00Z");
    const { pairing, devices, added } = setup(() => now);
    const { pairing: id, options } = await startPairing(pairing);
    const auth = new FakeAuthenticator();
    const dev = deviceKeyPair("secp384r1");
    const r = await pairing.finish({ pairing: id, credential: auth.create({ challenge: options.challenge, rpId: RP, origin: ORIGIN }), device: { name: "phone1", publicKey: dev.spki } }, CTX);
    const expires = "2027-01-25T10:00:00.000Z";
    expect(r).toEqual({ status: 200, body: { workspace: "demo", host: CTX.host, certPin: "pin", pipe: "pipe-1", deviceId: expect.any(String), expires } });
    const deviceId = (r.body as Body).deviceId;
    expect(devices.passkey(auth.id)).toEqual({ id: auth.id, name: "phone1", publicKey: auth.spki, alg: -7, signCount: 0, created: "2026-12-26T10:00:00.000Z", lastUsed: null });
    expect(devices.device(deviceId)).toEqual({ id: deviceId, name: "phone1", passkeyId: auth.id, publicKey: dev.spki, created: "2026-12-26T10:00:00.000Z", lastUsed: null, expires });
    expect(added).toEqual(["phone1"]);
    // the pairing is used up
    expect((await pairing.finish({ pairing: id, credential: auth.create({ challenge: options.challenge, rpId: RP, origin: ORIGIN }), device: { name: "x", publicKey: dev.spki } }, CTX)).body).toEqual({ error: "code_used" });
  });

  const bad = async (make: (auth: FakeAuthenticator, challenge: string) => unknown, error: string, devicePub = deviceKeyPair().spki) => {
    const { pairing, devices } = setup();
    const { pairing: id, options } = await startPairing(pairing);
    const auth = new FakeAuthenticator();
    const r = await pairing.finish({ pairing: id, credential: make(auth, options.challenge), device: { name: "phone1", publicKey: devicePub } }, CTX);
    expect(r.body).toEqual({ error });
    expect(devices.list()).toEqual({ passkeys: [], devices: [] });
  };

  test("bad origin", () => bad((a, challenge) => a.create({ challenge, rpId: RP, origin: "android:apk-key-hash:BBBB" }), "bad_origin"));
  test("bad challenge", () => bad((a) => a.create({ challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", rpId: RP, origin: ORIGIN }), "bad_credential"));
  test("wrong type", () => bad((a, challenge) => a.create({ challenge, rpId: RP, origin: ORIGIN, type: "webauthn.get" }), "bad_credential"));
  test("wrong rp id", () => bad((a, challenge) => a.create({ challenge, rpId: "other.example.com", origin: ORIGIN }), "bad_credential"));
  test("no user verification", () => bad((a, challenge) => a.create({ challenge, rpId: RP, origin: ORIGIN, flags: FLAG_UP | FLAG_AT }), "bad_credential"));
  test("a device key that is not EC P-256 or P-384", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    return bad((a, challenge) => a.create({ challenge, rpId: RP, origin: ORIGIN }), "bad_credential", rsa);
  });
  test("junk", () => bad(() => ({ response: { clientDataJSON: "!!" } }), "bad_credential"));

  test("an unknown pairing is expired", async () => {
    const { pairing } = setup();
    expect(await pairing.finish({ pairing: "nope", credential: {}, device: {} }, CTX)).toEqual({ status: 403, body: { error: "expired" } });
  });

  test("COSE to SPKI", () => {
    const a = new FakeAuthenticator();
    expect(coseToSpki(a.cose())).toBe(a.spki);
    expect(coseToSpki(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe("pairing in the daemon", () => {
  async function daemon(listen: string) {
    const dir = tmp();
    writeFileSync(join(dir, "AGENTS.md"), "You are the orchestrator.\n");
    const config = makeConfig({ providers: ["openai", "anthropic"], web: { listen, allow: ["192.168.1.0/24"] }, phone: PHONE }, dir);
    const d = new Daemon({ config, backend: new FakeAgents({}).factory, herd: null, healthAtStart: false, healthIntervalMs: 0, retryFailedMs: 0, env: {}, platform: "linux", cgroup: "", webLog: () => {} });
    await d.start();
    daemons.push(d);
    return { d, dir };
  }

  test("kmalu pair, the HTTPS endpoints, kmalu devices and revoke", async () => {
    const { d, dir } = await daemon("0.0.0.0:0");
    const notices: string[] = [];
    const view = (await cliClient(dir))!;
    view.on((m: DaemonMessage) => {
      if (m.type === "notice") notices.push(m.text);
    });

    const out: string[] = [];
    const err: string[] = [];
    expect(await pairMain([dir, "--name", "phone1"], (l) => out.push(l), (l) => err.push(l), { tty: false })).toBe(0);
    expect(err).toEqual([]);
    const host = d.web!.url!.slice("https://".length);
    expect(out[0]).toBe(`Host: https://${host}`);
    const code = out[1]!.match(/^Code: ([0-9A-Z]{4}-[0-9A-Z]{4})$/)![1]!;
    expect(out[2]).toBe("Name: phone1");
    expect(out[4]).toContain("▀");

    const base = `https://127.0.0.1:${d.web!.port}`;
    const tls = { rejectUnauthorized: false };
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers }, tls });
    expect((await fetch(base + "/phone/pair/start", { tls })).status).toBe(405);
    expect((await post("/phone/pair/start", { code: "0000-0000", name: "x" })).status).toBe(403);
    // no cookie and no Origin check: the app is not a browser
    const start = await post("/phone/pair/start", { code, name: "x" }, { Origin: "https://evil.example" });
    expect(start.status).toBe(200);
    const { pairing, options } = (await start.json()) as Body;
    const auth = new FakeAuthenticator();
    const dev = deviceKeyPair();
    const finish = await post("/phone/pair/finish", { pairing, credential: auth.create({ challenge: options.challenge, rpId: RP, origin: ORIGIN }), device: { name: "phone1", publicKey: dev.spki } });
    expect(finish.status).toBe(200);
    const body = (await finish.json()) as Body;
    expect(body).toMatchObject({ workspace: "test", host: `127.0.0.1:${d.web!.port}`, certPin: d.web!.certPin, pipe: null });
    expect(body.certPin).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (let i = 0; i < 50 && !notices.length; i++) await Bun.sleep(10);
    expect(notices).toContain("Phone 'phone1' added");

    out.length = 0;
    expect(await devicesMain([dir], (l) => out.push(l), (l) => err.push(l))).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("Passkeys:");
    expect(text).toContain("phone1");
    expect(text).not.toContain(auth.spki);
    expect(text).not.toContain(dev.spki);
    expect(text).not.toContain(auth.id);

    const revoked: string[] = [];
    d.devices.onRevoke((r) => revoked.push(...r.devices.map((x) => x.id)));
    out.length = 0;
    expect(await devicesMain(["revoke", "phone1", dir], (l) => out.push(l), (l) => err.push(l))).toBe(0);
    expect(out[0]).toBe("Revoked 'phone1': 1 passkey(s), 1 device key(s). Its open sessions are closed.");
    expect(revoked).toEqual([body.deviceId]);
    expect(await devicesMain(["revoke", "phone1", dir], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(err.at(-1)).toBe("kmalu devices: no passkey or device is named 'phone1'");
    for (let i = 0; i < 50 && !notices.includes("Phone 'phone1' revoked"); i++) await Bun.sleep(10);
    expect(notices).toContain("Phone 'phone1' revoked");
    view.close();
  });

  test("offline revoke and deny-restart edit devices.json only under the daemon lock", async () => {
    const dir = tmp();
    const out: string[] = [];
    const err: string[] = [];
    expect(await devicesMain(["revoke", "phone1", dir], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(err.at(-1)).toContain("no phone is paired there");
    const file = join(dir, ".kmalu", "devices.json");
    mkdirSync(join(dir, ".kmalu"), { recursive: true });
    const devices = new Devices(file);
    pairTestPhone(devices, "phone1");
    const tablet = pairTestPhone(devices, "tablet");
    devices.setRestart("tablet", true);
    const permission = () => new Devices(file).passkey(tablet.passkey.id)?.restart;
    const change = (op: string) => devicesMain([op, "tablet", dir], l => out.push(l), l => err.push(l));
    // A daemon that holds the lock but does not answer yet (starting): nothing changes.
    const lock = holdLock(join(dir, ".kmalu", "daemon.lock"))!;
    expect(await devicesMain(["revoke", "phone1", dir], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(err.at(-1)).toContain("workspace locked");
    expect(await change("deny-restart")).toBe(1);
    expect(permission()).toBe(true);
    lock.release();
    expect(await change("deny-restart")).toBe(0);
    expect(await change("allow-restart")).toBe(1);
    expect(permission()).toBeUndefined();
    expect(new Devices(file).device(tablet.device.id)).toBeDefined();
    expect(await devicesMain(["revoke", "phone1", dir], (l) => out.push(l), (l) => err.push(l))).toBe(0);
    expect(out.at(-1)).toBe(`No daemon runs: revoked 'phone1' in ${file}: 1 passkey(s), 1 device key(s).`);
    expect(new Devices(file).list().passkeys.map((p) => p.name)).toEqual(["tablet"]);
    expect(await devicesMain(["revoke", "phone1", dir], (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(err.at(-1)).toBe("kmalu devices: no passkey or device is named 'phone1'");
  });

  test("a loopback page has no pairing", async () => {
    const { d, dir } = await daemon("127.0.0.1:0");
    const err: string[] = [];
    expect(await pairMain([dir], () => {}, (l) => err.push(l))).toBe(1);
    expect(err[0]).toContain("needs the web page on a LAN address");
    const res = await fetch(`http://127.0.0.1:${d.web!.port}/phone/pair/start`, { method: "POST", body: "{}" });
    expect(res.status).toBe(404);
  });
});
