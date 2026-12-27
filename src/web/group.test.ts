import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../daemon/daemon";
import { FakeAgents } from "../daemon/fake-agents";
import { PROTOCOL_VERSION, type DaemonMessage, type ForWorkspace, type GroupMember } from "../daemon/protocol";
import { connect } from "../daemon/server";
import { makeConfig } from "../testing/config";
import { groupDirs, groupRefusal } from "./group";

type Msg = ForWorkspace<DaemonMessage>;

const daemons: Daemon[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
});

/** Two workspace folders side by side: `<root>/personal` and `<root>/work`. */
function folders() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kgrp-")));
  const dirs = { personal: join(root, "personal"), work: join(root, "work") };
  for (const [name, dir] of Object.entries(dirs)) {
    mkdirSync(dir);
    writeFileSync(join(dir, "AGENTS.md"), "You are the orchestrator.\n");
    writeFileSync(join(dir, "kmalu.toml"), `name = "${name}"\n`);
  }
  return dirs;
}

async function daemon(name: string, dir: string, web: { listen: string; group?: string[] }) {
  const config = makeConfig({ name, owner_name: "Alex", providers: ["openai", "anthropic"], web }, dir);
  const d = new Daemon({ config, backend: new FakeAgents({}).factory, herd: null, healthAtStart: false, healthIntervalMs: 0, retryFailedMs: 0, env: {}, platform: "linux", cgroup: "", groupRetryMs: 50, intakeIntervalMs: 0 });
  await d.start();
  daemons.push(d);
  return d;
}

/** A signed-in browser on `d`'s page. */
async function browser(d: Daemon) {
  const web = d.web!;
  const origin = `http://127.0.0.1:${web.port}`;
  const res = await fetch(web.loginUrl().replace("localhost", "127.0.0.1"), { redirect: "manual" });
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const info = async () => (await (await fetch(`${origin}/api/info`, { headers: { Cookie: cookie } })).json()) as { workspaces: GroupMember[] };
  const ws = new WebSocket(`ws://127.0.0.1:${web.port}/ws`, { headers: { Cookie: cookie, Origin: origin } } as unknown as string[]);
  sockets.push(ws);
  const inbox: Msg[] = [];
  const waiters: (() => void)[] = [];
  ws.onmessage = (e) => {
    inbox.push(JSON.parse(String(e.data)));
    for (const w of waiters.splice(0)) w();
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("websocket error"));
  });
  /** The next message that matches (earlier ones that do not match stay in the inbox). */
  const next = async (match: (m: Msg) => boolean, ms = 3000): Promise<Msg> => {
    const end = Date.now() + ms;
    for (;;) {
      const i = inbox.findIndex(match);
      if (i >= 0) return inbox.splice(i, 1)[0]!;
      if (Date.now() > end) throw new Error(`no matching message; got ${JSON.stringify(inbox.map((m) => [m.type, m.workspace]))}`);
      await Promise.race([new Promise<void>((r) => waiters.push(r)), Bun.sleep(50)]);
    }
  };
  const peer = (name: string, state: GroupMember["state"]) => next((m) => m.type === "peer" && m.peer.name === name && m.peer.state === state);
  return { ws, next, peer, info, send: (m: Record<string, unknown>) => ws.send(JSON.stringify(m)) };
}

describe("[web] group", () => {
  test("folders resolve against the workspace, by real path, without the workspace itself", () => {
    const dirs = folders();
    const config = makeConfig({ name: "personal", providers: ["openai"], web: { listen: "off", group: ["../work", dirs.personal, "../work/"] } }, dirs.personal);
    expect(groupDirs(config)).toEqual([dirs.work]);
    expect(groupRefusal(config, dirs.work)).toBeNull();
    expect(groupRefusal(config, join(dirs.personal, "..", "work"))).toBeNull();
    expect(groupRefusal(config, "/elsewhere")).toBe("personal does not list /elsewhere in [web] group");
    expect(makeConfig({ providers: ["openai"] }).workspace.web.group).toEqual([]);
  });

  test("grouped when both list each other: tagged messages, writes reach only their daemon", async () => {
    const dirs = folders();
    const work = await daemon("work", dirs.work, { listen: "off", group: ["../personal"] });
    const personal = await daemon("personal", dirs.personal, { listen: "127.0.0.1:0", group: ["../work"] });
    const b = await browser(personal);
    expect(await b.next((m) => m.type === "welcome" && m.workspace === "personal")).toMatchObject({ profile: "personal" });
    await b.peer("work", "online");
    expect(await b.next((m) => m.type === "welcome" && m.workspace === "work")).toMatchObject({ profile: "work" });

    const info = await b.info();
    expect(info.workspaces.map((w) => [w.name, w.own ?? false, w.local, w.state, w.online, w.grouped])).toEqual([
      ["personal", true, true, "online", true, true],
      ["work", false, true, "online", true, true],
    ]);

    b.send({ type: "status", workspace: "work" });
    expect(await b.next((m) => m.type === "status")).toMatchObject({ workspace: "work" });
    b.send({ type: "status" });
    expect(await b.next((m) => m.type === "status")).toMatchObject({ workspace: "personal" });

    b.send({ type: "queue_add", project: "", title: "Only for work", workspace: "work" });
    expect(await b.next((m) => m.type === "ok" && m.re === "queue_add")).toMatchObject({ workspace: "work" });
    expect(work.queue.list().map((q) => q.title)).toEqual(["Only for work"]);
    expect(personal.queue.list()).toEqual([]);

    b.send({ type: "plan_start", topic: "Search", workspace: "work" });
    expect(await b.next((m) => m.type === "ok" && m.re === "plan_start")).toMatchObject({ workspace: "work" });
    expect(work.planning?.topic).toBe("Search");
    expect(personal.planning).toBeUndefined();

    b.send({ type: "subscribe", agent: "orch", workspace: "work" });
    expect(await b.next((m) => m.type === "history")).toMatchObject({ agent: "orch", workspace: "work" });

    b.send({ type: "input", agent: "orch", workspace: "work", text: "/help" });
    expect(await b.next((m) => m.type === "event" && m.event.type === "warning")).toMatchObject({
      workspace: "work", event: { message: expect.stringContaining("/reload") },
    });
    b.send({ type: "shutdown", workspace: "work" });
    expect(await b.next((m) => m.type === "error" && m.re === "shutdown")).toMatchObject({ message: "not allowed from the web page" });
    b.send({ type: "status", workspace: "acme" });
    expect(await b.next((m) => m.type === "error" && m.re === "status")).toMatchObject({ message: "unknown workspace acme" });
  });

  test("the peer refuses a disallowed type from a grouped page itself", async () => {
    const dirs = folders();
    const work = await daemon("work", dirs.work, { listen: "off", group: [dirs.personal] });
    const c = await connect(work.socketPath);
    c.send({ type: "hello", v: PROTOCOL_VERSION, client: "view", group: dirs.personal });
    expect(await c.wait((m) => m.type === "welcome")).toMatchObject({ group: [dirs.personal] });
    c.send({ type: "shutdown" });
    expect(await c.wait((m) => m.type === "error")).toMatchObject({ re: "shutdown", message: "not allowed from a grouped page" });
    c.send({ type: "status" });
    expect(await c.wait((m) => m.type === "status")).toMatchObject({ type: "status" });
    c.close();

    const other = await connect(work.socketPath);
    other.send({ type: "hello", v: PROTOCOL_VERSION, client: "cli", group: dirs.personal });
    expect(await other.wait((m) => m.type === "error")).toMatchObject({ re: "hello" });
    await other.closed;
  });

  test("not grouped when one side does not list the other", async () => {
    const dirs = folders();
    const work = await daemon("work", dirs.work, { listen: "off" });
    const personal = await daemon("personal", dirs.personal, { listen: "127.0.0.1:0", group: ["../work"] });
    const b = await browser(personal);
    const m = await b.peer("work", "not_grouped");
    expect(m.type === "peer" && m.peer.reason).toBe(`work does not list ${dirs.personal} in [web] group`);
    b.send({ type: "queue_add", project: "", title: "x", workspace: "work" });
    expect(await b.next((x) => x.type === "error" && x.re === "queue_add")).toMatchObject({ message: "work is not grouped" });
    expect(work.queue.list()).toEqual([]);
    expect((await b.info()).workspaces[1]).toMatchObject({ name: "work", state: "not_grouped", grouped: false });

    // The other way round: work lists personal, personal does not list work. work's page shows nothing of personal.
    await work.stop();
    const work2 = await daemon("work", dirs.work, { listen: "127.0.0.1:0" });
    expect((await (await browser(work2)).info()).workspaces.map((w) => w.name)).toEqual(["work"]);
  });

  test("a peer that is down shows offline, then online when it starts, offline when it stops", async () => {
    const dirs = folders();
    const personal = await daemon("personal", dirs.personal, { listen: "127.0.0.1:0", group: ["../work"] });
    const b = await browser(personal);
    const down = await b.peer("work", "offline");
    expect(down.type === "peer" && down.peer.reason).toContain("no kmalu daemon runs");
    b.send({ type: "status", workspace: "work" });
    expect(await b.next((m) => m.type === "error" && m.re === "status")).toMatchObject({ message: "work is offline" });

    const work = await daemon("work", dirs.work, { listen: "off", group: ["../personal"] });
    await b.peer("work", "online");
    await work.stop();
    const stopped = await b.peer("work", "offline");
    expect(stopped.type === "peer" && stopped.peer.reason).toBe("the daemon of work stopped");
    await daemon("work", dirs.work, { listen: "off", group: ["../personal"] });
    await b.peer("work", "online");
    // The serving daemon kept running all along.
    b.send({ type: "status" });
    expect(await b.next((m) => m.type === "status")).toMatchObject({ workspace: "personal" });
  });
});
