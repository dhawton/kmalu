import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { ORCH } from "../bus";
import { Daemon } from "../daemon/daemon";
import { FakeAgents } from "../daemon/fake-agents";
import { makeConfig } from "../testing/config";
import { Devices } from "./devices";
import { PhoneHub } from "./hub";
import { CLOSE, DATA, frame, NOTIFY, OPEN, Pipe, pipeId } from "./pipe";
import { pemChain } from "./session";
import { connectPhone, pairTestPhone, TEST_ORIGIN, TEST_RP_ID, TestPhone } from "./testing";
import { generateKeyPairSync } from "node:crypto";
import { selfSigned } from "../web/tls";

const daemons: Daemon[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
  for (const c of cleanups.splice(0).reverse()) c();
});

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "kphone-")));
const PHONE = { enabled: true, rp_id: TEST_RP_ID, app_origins: [TEST_ORIGIN] };
const TOKEN = "pipe-token-0123456789-0123456789-abcdef";

async function until(fn: () => boolean, what = "condition", ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(10);
  }
}

async function startDaemon(extra: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const dir = tmp();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "AGENTS.md"), "You are the orchestrator.\n");
  const config = makeConfig({ providers: ["openai", "anthropic"], web: { listen: "0.0.0.0:0", allow: ["10.0.0.5"] }, phone: PHONE, ...extra }, dir);
  const answers: { allow: boolean }[] = [];
  const fakes = new FakeAgents({
    [ORCH]: async (t) => {
      if (t.input.includes("send")) answers.push(await t.permission("mail_reply", { body: "hi" }));
      else t.say("ok");
    },
  });
  const logs: string[] = [];
  const d = new Daemon({ config, backend: fakes.factory, herd: null, healthAtStart: false, healthIntervalMs: 0, retryFailedMs: 0, env, platform: "linux", cgroup: "", webLog: (l) => logs.push(l) });
  await d.start();
  daemons.push(d);
  return { d, answers, logs };
}

describe("phone sessions in the daemon (LAN)", () => {
  test("wss /phone: handshake, view messages, history_before, approvals with the passkey, revoke", async () => {
    const { d, answers } = await startDaemon();
    const { device, passkey } = pairTestPhone(d.devices!);
    const phone = new TestPhone({ workspace: "test", device });
    const c = await connectPhone(`wss://127.0.0.1:${d.web!.port}/phone`, phone);
    expect(await c.next()).toMatchObject({ type: "phone_welcome", deviceId: device.id, workspace: "test" });
    expect(await c.next()).toMatchObject({ type: "welcome", profile: "test" });
    expect(await c.next((m) => m.type === "notice")).toMatchObject({ text: "Phone 'phone1' connected (LAN)" });

    c.send({ type: "shutdown" });
    expect(await c.next((m) => m.type === "error")).toMatchObject({ re: "shutdown", message: "not allowed from a phone" });

    d.userInput(ORCH, "first");
    await d.runners.get(ORCH)!.whenIdle();
    await Bun.sleep(5);
    d.userInput(ORCH, "second");
    await d.runners.get(ORCH)!.whenIdle();
    const all = d.runners.get(ORCH)!.store.read();
    expect(all.length).toBeGreaterThan(2);
    const last = all.at(-1)!;
    c.send({ type: "history_before", agent: "orchestrator", before: last.ts, limit: 1 });
    const h = await c.next((m) => m.type === "history");
    expect(h.before).toBe(last.ts);
    expect(h.agent).toBe(ORCH);
    const entries = h.entries as { ts: string }[];
    expect(entries).toHaveLength(1);
    expect(entries[0]!.ts < last.ts).toBe(true);
    c.send({ type: "history_before", agent: ORCH, before: all[0]!.ts });
    expect((await c.next((m) => m.type === "history")).entries).toEqual([]);

    // An approval from the phone needs the passkey.
    d.userInput(ORCH, "send it");
    await until(() => d.questions().length === 1, "approval");
    const q = d.questions()[0]!;
    c.send({ type: "user_reply", re: q.id, text: "yes" });
    expect(await c.next((m) => m.type === "error")).toEqual({ type: "error", re: q.id, message: "approval_needs_passkey" });
    expect(d.questions()).toHaveLength(1);
    const signer = new TestPhone({ workspace: "test", passkey });
    signer.th3 = phone.th3;
    c.send({ type: "user_reply", re: q.id, text: "yes", webauthn: signer.approve(q.id, "yes") });
    await until(() => answers.length === 1, "answer");
    expect(answers[0]).toEqual({ allow: true });

    d.devices!.revoke("phone1");
    await c.closed;
    expect(c.error?.message).toBe("closed");
  });

  test("the passkey path over wss makes a new device key; /phone needs [phone] enabled", async () => {
    const { d } = await startDaemon();
    const { passkey } = pairTestPhone(d.devices!);
    const phone = new TestPhone({ workspace: "test", passkey });
    const c = await connectPhone(`wss://127.0.0.1:${d.web!.port}/phone`, phone);
    const w = await c.next();
    expect(d.devices!.device(w.deviceId as string)?.publicKey).toBe(phone.newDevice!.publicKey);
    c.ws.close();

    const { d: off } = await startDaemon({ phone: undefined });
    const res = await fetch(`https://127.0.0.1:${off.web!.port}/phone`, { tls: { rejectUnauthorized: false } } as RequestInit);
    expect(res.status).toBe(404);
  });
});

/** A fake relay: the daemon side of `/pipe/daemon`. */
function fakeRelay(token = TOKEN) {
  const frames: Buffer[] = [];
  const auths: string[] = [];
  let sock: ServerWebSocket<unknown> | undefined;
  let connects = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      auths.push(req.headers.get("authorization") ?? "");
      if (new URL(req.url).pathname !== "/pipe/daemon" || req.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      return srv.upgrade(req) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        sock = ws;
        connects++;
      },
      message(_ws, m) {
        frames.push(Buffer.from(m as Buffer));
      },
      close(ws) {
        if (sock === ws) sock = undefined;
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    url: `http://127.0.0.1:${server.port}`,
    frames,
    auths,
    get connects() {
      return connects;
    },
    get online() {
      return !!sock;
    },
    send: (b: Buffer) => sock!.sendBinary(b),
    drop: () => sock?.close(),
    /** The next frame of a type from the daemon. */
    async take(type: number) {
      await until(() => frames.some((f) => f[0] === type), `frame 0x${type.toString(16)}`);
      return frames.splice(frames.findIndex((f) => f[0] === type), 1)[0]!;
    },
  };
}

function hubSetup() {
  const dir = tmp();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devices = new Devices(join(dir, "devices.json"));
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const tls = { chain: pemChain(selfSigned(privateKey, ["localhost"], Date.now())), key: privateKey };
  const notices: string[] = [];
  const hub = new PhoneHub({
    workspace: "demo", devices, tls: () => tls,
    settings: () => ({ rp_id: TEST_RP_ID, app_origins: [TEST_ORIGIN], device_days: 30 }),
    bridge: { open: (c) => c.send({ type: "welcome", v: 1, workspace: "/w", profile: "demo", pid: 1, owner: "x" }), message: () => {}, closed: () => {} },
    isApproval: () => false, notice: (t) => notices.push(t), log: () => {},
  });
  cleanups.push(() => hub.stop());
  return { hub, devices, notices };
}

describe("relay pipe", () => {
  test("pipe id from the token", () => {
    expect(pipeId(TOKEN)).toHaveLength(22);
    expect(pipeId(TOKEN)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(pipeId(TOKEN)).not.toBe(pipeId(`${TOKEN}x`));
  });

  test("open, data, close, reconnect; the token stays out of the logs", async () => {
    const relay = fakeRelay();
    const { hub, devices, notices } = hubSetup();
    const { device } = pairTestPhone(devices);
    const logs: string[] = [];
    const pipe = new Pipe({ url: relay.url, token: async () => TOKEN, hub, log: (l) => logs.push(l), backoff: { base: 20, max: 40 } });
    cleanups.push(() => pipe.stop());
    pipe.start();
    await until(() => relay.online && pipe.online, "pipe up");
    expect(relay.auths.at(-1)).toBe(`Bearer ${TOKEN}`);
    expect(pipe.id).toBe(pipeId(TOKEN));

    const sid = Buffer.alloc(16, 7);
    const phone = new TestPhone({ workspace: "demo", device });
    relay.send(frame(OPEN, sid));
    relay.send(frame(DATA, sid, phone.h1()));
    const h2 = await relay.take(DATA);
    expect(h2.subarray(1, 17)).toEqual(sid);
    relay.send(frame(DATA, sid, phone.h3(h2.subarray(17))));
    const welcome = await relay.take(DATA);
    expect(phone.open(welcome.subarray(17))).toMatchObject({ type: "phone_welcome", deviceId: device.id });
    expect(phone.open((await relay.take(DATA)).subarray(17))).toMatchObject({ type: "welcome" });
    await until(() => notices.length === 1, "notice");
    expect(notices).toEqual(["Phone 'phone1' connected (relay)"]);
    relay.send(frame(CLOSE, sid));
    await until(() => notices.length === 2, "close notice");
    expect(notices[1]).toBe("Phone 'phone1' disconnected (relay)");

    // A bad frame from the phone: the daemon closes that session with 0x03.
    const sid2 = Buffer.alloc(16, 8);
    relay.send(frame(OPEN, sid2));
    relay.send(frame(DATA, sid2, Buffer.from("nope")));
    expect((await relay.take(CLOSE)).subarray(1, 17)).toEqual(sid2);

    // The relay drops the socket: the pipe connects again.
    relay.drop();
    await until(() => relay.connects === 2 && pipe.online, "reconnect");
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  test("a wrong token is retried with backoff and never logged", async () => {
    const relay = fakeRelay();
    const { hub } = hubSetup();
    const logs: string[] = [];
    const pipe = new Pipe({ url: relay.url, token: async () => "wrong-token-wrong-token-wrong-token", hub, log: (l) => logs.push(l), backoff: { base: 10, max: 20 } });
    cleanups.push(() => pipe.stop());
    pipe.start();
    await until(() => relay.auths.length >= 3, "retries");
    expect(pipe.online).toBe(false);
    expect(logs.join("\n")).not.toContain("wrong-token");
  });

  test("notify goes out when open items go up, at most once per 30 s", async () => {
    const relay = fakeRelay();
    const { hub } = hubSetup();
    let now = 1_000_000;
    const pipe = new Pipe({ url: relay.url, token: async () => TOKEN, hub, log: () => {}, now: () => now });
    cleanups.push(() => pipe.stop());
    pipe.openItems(2, true); // the count at start: no push
    pipe.start();
    await until(() => pipe.online, "pipe up");
    pipe.openItems(3);
    const n = await relay.take(NOTIFY);
    expect(n.subarray(1, 17)).toEqual(Buffer.alloc(16));
    const body = JSON.parse(n.subarray(17).toString());
    expect(body.count).toBe(3);
    expect(body.ref).toMatch(/^[A-Za-z0-9_-]{12}$/);
    pipe.openItems(2);
    pipe.openItems(4);
    await Bun.sleep(30);
    expect(relay.frames.filter((f) => f[0] === NOTIFY)).toHaveLength(0);
    now += 30_000;
    pipe.openItems(5);
    expect(JSON.parse((await relay.take(NOTIFY)).subarray(17).toString()).count).toBe(5);
  });

  test("the daemon starts the pipe from [relay] pipe and pushes notify for a new question", async () => {
    const relay = fakeRelay();
    const { d } = await startDaemon({ relay: { pipe: true, url: relay.url, pipe_token_env: "KMALU_PIPE_TOKEN" } }, { KMALU_PIPE_TOKEN: TOKEN });
    await until(() => !!d.pipe?.online, "pipe up");
    d.userInput(ORCH, "send it");
    const n = await relay.take(NOTIFY);
    expect(JSON.parse(n.subarray(17).toString()).count).toBe(1);
  });

  test("[relay] pipe needs [phone] enabled", async () => {
    const { d, logs } = await startDaemon({ phone: undefined, relay: { pipe: true, url: "https://relay.example.com", pipe_token_env: "KMALU_PIPE_TOKEN" } });
    expect(d.pipe).toBeUndefined();
    expect(logs.join("\n")).toContain("[relay] pipe needs [phone] enabled");
  });
});
