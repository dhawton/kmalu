import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORCH } from "../bus";
import { Daemon } from "../daemon/daemon";
import { FakeAgents } from "../daemon/fake-agents";
import type { RestartOffer } from "../daemon/protocol";
import { makeConfig } from "../testing/config";
import { devicesMain } from "./command";
import { Devices } from "./devices";
import { NO_RESTART } from "./hub";
import { approvalChallenge, restartChallenge } from "./session";
import { pairTestPhone, TEST_ORIGIN, TEST_RP_ID, TestPhone } from "./testing";

const daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) {
    await d.stop();
    rmSync(d.config.dir, { recursive: true, force: true });
  }
});

const workspace = "test";
const prepare = { type: "restart_prepare", workspace };
async function setup(opts: { off?: boolean; managed?: boolean; fail?: boolean; denied?: boolean } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "krestart-")));
  writeFileSync(join(dir, "AGENTS.md"), "test");
  const config = makeConfig({
    providers: ["openai", "anthropic"], web: { listen: "0.0.0.0:0", allow: ["10.0.0.5"] },
    phone: { enabled: true, rp_id: TEST_RP_ID, app_origins: [TEST_ORIGIN], ...(!opts.off && { restart: true }) },
  }, dir);
  const launches: string[][] = [];
  const fakes = new FakeAgents({ [ORCH]: async (t) => { await t.permission("mail_reply"); } });
  const d = new Daemon({
    config, backend: fakes.factory, herd: null, healthAtStart: false, healthIntervalMs: 0, retryFailedMs: 0,
    webLog: () => {}, platform: "linux", cgroup: opts.managed ? "0::/system.slice/kmalu.test.service" : "",
    launch: (cmd) => {
      launches.push(cmd);
      if (opts.fail) throw new Error("private-path");
    },
  });
  await d.start();
  daemons.push(d);
  const paired = pairTestPhone(d.devices);
  if (!opts.denied) d.devices.setRestart("phone1", true);

  // The same sealed session a LAN WebSocket or relay DATA stream feeds into the daemon.
  function login(relay = false, restart = true, { device, passkey } = paired) {
    const phone = new TestPhone({ workspace, device, restart: restart || undefined });
    const frames: Buffer[] = [];
    const s = d.phone!.accept({ send: b => frames.push(Buffer.from(b)), close: () => {} }, relay);
    s.onBytes(phone.h1());
    s.onBytes(phone.h3(frames.shift()!));
    const welcome = phone.open(frames.shift()!);
    const send = (msg: unknown) => s.onBytes(phone.seal(msg));
    const next = async (type: string) => {
      for (let i = 0; i < 200; i++) {
        while (frames.length) {
          const m = phone.open(frames.shift()!);
          if (m.type === type) return m;
          if (m.type === "error") throw new Error(String(m.message));
        }
        await Bun.sleep(5);
      }
      throw new Error(`expected ${type}`);
    };
    const offer = async () => {
      send(prepare);
      return await next("restart_offer") as unknown as RestartOffer;
    };
    const confirm = (o: RestartOffer, webauthn = passkey.assert(restartChallenge(phone.th3!, o))) =>
      ({ type: "restart_confirm", workspace, id: o.id, webauthn });
    const error = async (msg: unknown) => {
      send(msg);
      return (await next("error")).message;
    };
    return { welcome, phone, s, send, next, offer, confirm, error };
  }
  return { d, dir, launches, paired, login };
}

test("workspace default off, old H1 and a second passkey cannot prepare", async () => {
  const off = await setup({ off: true });
  const a = off.login();
  expect(a.welcome.restart).toBeUndefined();
  expect(await a.error(prepare)).toBe("restart_disabled");
  const { d, login } = await setup();
  for (const c of [login(false, false), login(false, true, pairTestPhone(d.devices, "other"))]) {
    expect(Object.keys(c.welcome).sort()).toEqual(["deviceId", "expires", "type", "workspace"]);
    expect(await c.error(prepare)).toBe("restart_denied");
  }
});

test("local CLI lists, enables and removes a persisted passkey permission; pairing again starts denied", async () => {
  const { d, dir, login } = await setup({ denied: true });
  const cli = async (...args: string[]) => {
    const lines: string[] = [];
    expect(await devicesMain([...args, dir], l => lines.push(l), () => {})).toBe(0);
    return lines.join("\n");
  };
  expect(await cli()).toMatch(/phone1 .* no\n/);
  await cli("allow-restart", "phone1");
  expect(await cli()).toMatch(/phone1 .* yes\n/);
  expect(new Devices(d.devices.file).list().passkeys[0]!.restart).toBe(true);
  const c = login();
  const offer = await c.offer();
  await cli("deny-restart", "phone1");
  expect(await c.error(prepare)).toBe("restart_denied");
  await cli("allow-restart", "phone1");
  expect(await c.error(c.confirm(offer))).toBe("restart_mismatch");
  await cli("revoke", "phone1");
  expect(c.s.isOpen).toBe(false);
  expect(login(false, true, pairTestPhone(d.devices)).welcome.restart).toBeUndefined();
});

for (const relay of [false, true]) {
  test(`one launch over ${relay ? "relay" : "LAN"} with active work, receipt before close, metadata only`, async () => {
    const { d, dir, login, launches, paired } = await setup();
    const c = login(relay);
    d.userInput(ORCH, "private-task");
    await c.next("questions");
    const o = await c.offer();
    expect(o).toMatchObject({ workspace, route: relay ? "relay" : "lan", impact: { agents: 1, busy: 1, tasks: 0, reviews: 0, questions: 1 } });
    expect(c.welcome.restart).toEqual({ instance: o.instance });
    const msg = c.confirm(o);
    c.send(msg);
    c.send(msg);
    expect(await c.next("restart_accepted")).toEqual({ type: "restart_accepted", workspace, instance: o.instance, id: o.id });
    expect((await c.next("error")).message).toBe("restart_busy");
    expect(d.restartApproved).toBe(false);
    await d.stopped;
    expect(launches.map(cmd => cmd.slice(-3))).toEqual([["daemon", dir, "--wait-for-lock"]]);
    expect(existsSync(join(d.dir, "daemon-state.json"))).toBe(true);
    const audit = readFileSync(join(d.dir, "phone-audit.jsonl"), "utf8");
    expect(audit).toContain('"action":"restart_confirm","outcome":"accepted","passkey":true');
    for (const value of ["private-task", o.id, o.instance, paired.passkey.id, paired.device.id, "webauthn"]) expect(audit).not.toContain(value);
  });
}

test("managed daemon refuses, failed launch keeps serving and consumes the offer", async () => {
  const managed = await setup({ managed: true });
  const m = managed.login();
  expect(m.welcome.restart).toMatchObject({ managed: true });
  expect(await m.error(prepare)).toBe("restart_managed");
  expect(managed.launches).toHaveLength(0);
  const { login, launches } = await setup({ fail: true });
  const c = login();
  const msg = c.confirm(await c.offer());
  expect(await c.error(msg)).toBe("restart_failed");
  expect(await c.error(msg)).toBe("restart_mismatch");
  c.send({ type: "status" });
  expect((await c.next("status")).agents).toBeDefined();
  expect(launches).toHaveLength(1);
});

test("no text, tool, CLI or generic command can use the restart action or its assertion", async () => {
  const { d, login, launches, paired } = await setup();
  const c = login();
  for (const type of ["restart", "shutdown", "tool_call", "devices_restart"]) {
    expect(await c.error({ type, name: "restart_daemon", allow: true })).toBe("not allowed from a phone");
  }
  const webauthn = paired.passkey.assert(approvalChallenge(c.phone.th3!, "input", "restart"));
  expect(await c.error({ type: "input", id: "in", agent: ORCH, text: "restart", webauthn })).toBe(NO_RESTART);
  expect(await c.error({ type: "user_reply", re: "q", text: "restart", webauthn })).toBe(NO_RESTART);
  expect(await c.error({ ...prepare, command: "restart" })).toBe("bad_message");
  const proof = c.confirm(await c.offer());
  expect(await c.error({ type: "input", agent: ORCH, id: "in", text: "lgtm 1", webauthn: proof.webauthn })).toBe("approval_needs_passkey");
  expect(d.approvedPrs.size).toBe(0);
  expect(d.restartApproved).toBe(false);
  expect(launches).toHaveLength(0);
});

test("wrong purpose, workspace, impact, session, replaced offer and missing UV never launch", async () => {
  const { login, launches, paired } = await setup();
  const c = login();
  const other = login(true);
  expect(await c.error({ ...prepare, workspace: "other" })).toBe("restart_mismatch");
  const stale = await c.offer();
  const fresh = await c.offer();
  expect(await other.error(c.confirm(fresh))).toBe("restart_mismatch");
  expect(await c.error(c.confirm(stale))).toBe("restart_mismatch");
  const o = await c.offer();
  const ordinary = paired.passkey.assert(approvalChallenge(c.phone.th3!, o.id, ""));
  expect(await c.error(c.confirm(o, ordinary))).toBe("bad_passkey");
  expect(await c.error(c.confirm(o))).toBe("restart_mismatch");
  expect(await c.error(other.confirm(await c.offer()))).toBe("bad_passkey");
  expect(await c.error(c.confirm({ ...await c.offer(), workspace: "other" }))).toBe("bad_passkey");
  const changed = await c.offer();
  changed.impact.busy++;
  expect(await c.error(c.confirm(changed))).toBe("bad_passkey");
  paired.passkey.uv = false;
  expect(await c.error(c.confirm(await c.offer()))).toBe("bad_passkey");
  expect(launches).toHaveLength(0);
});

test("authorization and session are checked again while WebAuthn is pending", async () => {
  const { d, login, launches } = await setup();
  for (const action of ["toggle", "close", "revoke"]) {
    const c = login();
    c.send(c.confirm(await c.offer()));
    await Promise.resolve(); // handle() has entered checkAssertion
    if (action === "toggle") {
      d.devices.setRestart("phone1", false);
      d.devices.setRestart("phone1", true);
    } else if (action === "close") c.s.close();
    else d.devices.revoke("phone1");
    if (c.s.isOpen) expect((await c.next("error")).message).toBe("restart_denied");
    else await Bun.sleep(20);
    expect(launches).toHaveLength(0);
  }
});
