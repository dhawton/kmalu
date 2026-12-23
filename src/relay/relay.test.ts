import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Bus, type BusEvent } from "../bus/bus";
import { HashLog } from "../bus/log";
import { parseConfig } from "../config";
import { defaultsRaw } from "../testing/config";
import { RelayError } from "./client";
import { RelayConfigSchema, startRelay, tokenSource, type Relay, type RelayEvent, type RelayHandle, type RelayReply } from "./index";

const TOKEN = "tok-secret-1234567890";

/** A fake relay server: records calls, answers from scripts. */
class FakeRelay {
  events: { auth: string | null; body: { events: RelayEvent[] } }[] = [];
  statuses: unknown[] = [];
  acks: string[] = [];
  /** Status codes to answer the next /bridge/events calls with, before 200. */
  eventScript: number[] = [];
  /** Open replies: returned by claim until acked. */
  replies: RelayReply[] = [];
  /** Event seqs that always get a 422. */
  bad = new Set<number>();
  claims = 0;
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      if (auth !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
      if (url.pathname === "/bridge/events") {
        const body = (await req.json()) as { events: RelayEvent[] };
        this.events.push({ auth, body });
        const code = this.eventScript.shift();
        if (code) return new Response("x", { status: code });
        if (body.events.some((e) => this.bad.has(e.seq))) return new Response("bad", { status: 422 });
        return new Response("{}");
      }
      if (url.pathname === "/bridge/status") {
        this.statuses.push(await req.json());
        return new Response("{}");
      }
      if (url.pathname === "/bridge/replies/claim") {
        this.claims++;
        const open = this.replies.filter((r) => !this.acks.includes(r.id));
        if (!open.length) {
          await Bun.sleep(30);
          return new Response(null, { status: 204 });
        }
        return Response.json(open);
      }
      const m = url.pathname.match(/^\/bridge\/replies\/([^/]+)\/ack$/);
      if (m) {
        this.acks.push(decodeURIComponent(m[1]!));
        return new Response("{}");
      }
      return new Response("?", { status: 404 });
    },
  });
  get url() {
    return `http://127.0.0.1:${this.server.port}`;
  }
  allSent() {
    return this.events.flatMap((c) => c.body.events);
  }
}

let fake: FakeRelay;
let bus: Bus;
let handle: RelayHandle | null;
let lines: string[];
let busEvents: BusEvent[];

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

/** A reply long-poll that waits until the relay stops. */
const idleClaim: Relay["claim"] = (_wait, signal) =>
  new Promise<RelayReply[]>((resolve) => {
    signal!.addEventListener("abort", () => resolve([]), { once: true });
  });

function start(extra: Record<string, unknown> = {}, relay?: Relay, queueFile?: string) {
  const config = RelayConfigSchema.parse({
    enabled: true,
    url: fake.url,
    token_env: "TEST_RELAY_TOKEN",
    status_interval_seconds: 3600,
    reply_wait_seconds: 1,
    ...extra,
  });
  handle = startRelay({
    bus,
    config,
    profile: "main",
    relay,
    queueFile,
    log: (l) => lines.push(l),
    env: { TEST_RELAY_TOKEN: TOKEN },
    backoff: { base: 5, max: 20 },
  });
  return handle!;
}

beforeEach(() => {
  fake = new FakeRelay();
  lines = [];
  busEvents = [];
  const dir = mkdtempSync(join(tmpdir(), "kmalu-relay-"));
  bus = new Bus({
    log: new HashLog(join(dir, "messages.jsonl")),
    onEvent: (e) => {
      busEvents.push(e);
      handle?.handleEvent(e);
    },
  });
  bus.register({ id: "orch", role: "orchestrator" });
  bus.register({ id: "w1", role: "worker", task: "task one", branch: "feat/one" });
});

afterEach(async () => {
  // stop() waits for the relay's in-flight events, status and ack requests, which do not take the abort signal
  // (each has a 20 s timeout). Close the fake's connections right after stop() starts, so such a request fails at
  // once and the hook cannot outlast the 5 s hook limit.
  const stopping = handle?.stop();
  handle = null;
  fake.server.stop(true);
  await stopping;
});

const ask = (text = "Which db?", kind: "question" | "blocked" | "escalation" = "question") =>
  bus.post({ type: "ask", from: "w1", to: "orch", text, kind, nonblocking: true });

describe("config", () => {
  test("off by default, and enabled needs a url and a token source", () => {
    expect(RelayConfigSchema.parse({}).enabled).toBe(false);
    expect(() => RelayConfigSchema.parse({ enabled: true })).toThrow();
    expect(() => RelayConfigSchema.parse({ enabled: true, url: "https://relay.example.com" })).toThrow("token");
    expect(() => RelayConfigSchema.parse({ enabled: true, url: "http://relay.example.com", token_env: "T" })).toThrow("https");
    expect(RelayConfigSchema.parse({ enabled: true, url: "https://relay.example.com", token_command: ["cmd"] }).remote).toBe("full");
  });
  test("a workspace kmalu.toml may hold [relay]", () => {
    const c = parseConfig(
      "/tmp/x",
      { name: "main", prompt: "A.md", providers: ["openai"], relay: { enabled: true, url: "https://relay.example.com", token_env: "RELAY_TOKEN" } },
      defaultsRaw,
    );
    expect(c.workspace.relay?.url).toBe("https://relay.example.com");
  });
  test("startRelay returns null when disabled", () => {
    expect(startRelay({ bus, config: RelayConfigSchema.parse({}), profile: "main" })).toBeNull();
  });
  test("token from a command, never from the config text", async () => {
    expect(await tokenSource({ token_command: ["echo", "from-cmd"] })()).toBe("from-cmd");
    expect(await tokenSource({ token_env: "NOPE_X" }, {})()).toBeNull();
  });
});

describe("events", () => {
  test("ask, done and ask_user go out in the server's format", async () => {
    const r = start();
    const a = ask("Which db?\nPostgres or SQLite.");
    bus.post({ type: "report", from: "w1", to: "orch", text: "All done", kind: "done" });
    bus.post({ type: "report", from: "w1", to: "orch", text: "half way", kind: "progress" });
    bus.post({ type: "ask_user", from: "orch", to: "user", text: "Merge?", options: ["yes", "no"] });
    await r.flush();
    await until(() => fake.allSent().length >= 3);
    const sent = fake.allSent();
    expect(sent.map((e) => e.kind)).toEqual(["question", "done", "orch"]);
    const q = sent[0]!;
    expect(q).toMatchObject({ profile: "main", task: "w1", title: "Which db?", body: "Which db?\nPostgres or SQLite.", options: [] });
    expect(q.seq).toBe(bus.log.read().find((e) => e.id === a.message.id)!.seq);
    expect(sent[2]).toMatchObject({ task: "", options: ["yes", "no"] });
    expect(sent.every((e) => Number.isInteger(e.seq) && e.seq >= 1 && /Z$/.test(e.at))).toBe(true);
    expect(new Set(sent.map((e) => e.seq)).size).toBe(3);
    expect(fake.events.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  test("blocked and escalation asks keep their kind", async () => {
    start();
    ask("stuck", "blocked");
    ask("help", "escalation");
    await until(() => fake.allSent().length === 2);
    expect(fake.allSent().map((e) => e.kind)).toEqual(["blocked", "escalation"]);
  });

  test("batches hold at most 20 events", async () => {
    const batches: RelayEvent[][] = [];
    const r = start({}, {
      events: async (events) => { batches.push(events); },
      status: async () => {},
      claim: async (_wait, signal) => new Promise<RelayReply[]>((resolve) => {
        signal!.addEventListener("abort", () => resolve([]), { once: true });
      }),
      ack: async () => {},
    });
    // Queue every event before yielding to the send loop.
    const titles = Array.from({ length: 45 }, (_, i) => `q${i}`);
    for (const title of titles) ask(title);
    await r.flush();
    expect(batches.flat().map((e) => e.title)).toEqual(titles);
    expect(Math.max(...batches.map((batch) => batch.length))).toBeLessThanOrEqual(20);
    expect(batches.some((batch) => batch.length > 1)).toBe(true);
  });

  test("a long body is cut at 60,000 characters", async () => {
    start();
    ask("x".repeat(70_000));
    await until(() => fake.allSent().length === 1);
    expect(fake.allSent()[0]!.body.length).toBeLessThanOrEqual(60_000);
    expect(fake.allSent()[0]!.body.endsWith("[cut]")).toBe(true);
  });

  test("model switch notice only when configured", async () => {
    start();
    handle!.modelSwitch("w1", "sonnet", "sol");
    ask("after");
    await until(() => fake.allSent().length === 1);
    expect(fake.allSent()[0]!.title).toBe("after");
    await handle!.stop();
    start({ notify_model_switch: true });
    handle!.modelSwitch("w1", "sonnet", "sol");
    await until(() => fake.allSent().some((e) => e.kind === "progress" && e.title.includes("sonnet")));
  });
});

describe("retry and permanent errors", () => {
  test("a 503 and a network error are retried with backoff, nothing is lost", async () => {
    fake.eventScript = [503, 500, 429];
    start();
    ask("keep me");
    await until(() => fake.events.length >= 4);
    expect(fake.events.length).toBe(4);
    expect(fake.allSent().every((e) => e.title === "keep me")).toBe(true);
    expect(lines.some((l) => l.includes("retry"))).toBe(true);
  });

  test("a relay that is down: events wait, then go out when it is back", async () => {
    const port = fake.server.port;
    fake.server.stop(true);
    start({ url: `http://127.0.0.1:${port}` });
    ask("while down");
    await until(() => lines.some((l) => l.includes("sending events failed")));
    fake.server = Bun.serve({ port, fetch: (req) => (new URL(req.url).pathname === "/bridge/events" ? req.json().then((b) => (fake.events.push({ auth: req.headers.get("authorization"), body: b as never }), new Response("{}"))) : new Response(null, { status: 204 })) });
    await until(() => fake.allSent().length === 1, 4000);
    expect(fake.allSent()[0]!.title).toBe("while down");
  });

  test("a 422 batch is sent one by one; the bad event is dropped and logged", async () => {
    fake.eventScript = [503]; // makes the first three pile up into one batch
    start();
    const a = ask("good 1");
    const b = ask("bad");
    const c = ask("good 2");
    const seqOf = (id: string) => bus.log.read().find((e) => e.id === id)!.seq;
    fake.bad.add(seqOf(b.message.id));
    await until(() => lines.some((l) => l.includes("dropped")));
    await until(() => fake.events.some((x) => x.body.events.length === 1 && x.body.events[0]!.seq === seqOf(c.message.id)));
    expect(fake.events.some((x) => x.body.events.length === 1 && x.body.events[0]!.seq === seqOf(a.message.id))).toBe(true);
    // The bad event is not retried forever.
    const badTries = () => fake.allSent().filter((e) => e.seq === seqOf(b.message.id)).length;
    const n = badTries();
    await Bun.sleep(100);
    expect(badTries()).toBe(n);
    expect(lines.some((l) => l.includes(`seq ${seqOf(b.message.id)}`))).toBe(true);
  });

  test("a 400 on a single event drops it", async () => {
    fake.eventScript = [400];
    start();
    ask("never taken");
    await until(() => lines.some((l) => l.includes("dropped")));
    ask("next");
    await until(() => fake.allSent().some((e) => e.title === "next"));
    expect(fake.allSent().filter((e) => e.title === "never taken").length).toBe(1);
  });
});

describe("durable queue", () => {
  const queueFile = () => join(mkdtempSync(join(tmpdir(), "kmalu-relayq-")), ".kmalu", "relay-queue.json");
  const stored = (f: string) => (existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as RelayEvent[]) : []);

  test("an accepted event is on disk before delivery, and removed after it is delivered", async () => {
    const f = queueFile();
    fake.eventScript = [503];
    start({}, undefined, f);
    ask("persist me");
    expect(stored(f).map((e) => e.title)).toEqual(["persist me"]);
    await until(() => fake.allSent().length >= 2);
    await until(() => stored(f).length === 0);
  });

  test("events survive a restart, in order, and go out once the relay answers", async () => {
    // In-memory relays: delivery uses no sockets. The test waits on its attempt and delivery events, not on time.
    const f = queueFile();
    const attempt = Promise.withResolvers<void>();
    const refuse = (): Relay => ({
      events: async () => {
        attempt.resolve();
        throw new RelayError("/bridge/events: HTTP 503", 503);
      },
      status: async () => {},
      claim: idleClaim,
      ack: async () => {},
    });
    start({}, refuse(), f);
    ask("first");
    ask("second");
    await attempt.promise; // the relay tried and was refused: both events are still on disk
    await handle!.stop();
    handle = null;
    expect(stored(f).map((e) => e.title)).toEqual(["first", "second"]);

    const delivered: string[] = [];
    const done = Promise.withResolvers<void>();
    const answering: Relay = {
      events: async (events) => {
        delivered.push(...events.map((e) => e.title));
        if (delivered.length >= 2) done.resolve();
      },
      status: async () => {},
      claim: idleClaim,
      ack: async () => {},
    };
    const restarted = start({}, answering, f);
    await done.promise;
    await restarted.flush();
    expect(delivered).toEqual(["first", "second"]);
    expect(lines.some((l) => l.includes("recovered 2"))).toBe(true);
    expect(stored(f)).toEqual([]);
  });

  test("a corrupt queue file is ignored, not a crash", async () => {
    const f = queueFile();
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "{not json");
    start({}, undefined, f);
    ask("fine");
    await until(() => fake.allSent().length === 1);
    expect(lines.some((l) => l.includes("unreadable"))).toBe(true);
  });

  test("a permanently refused event is removed from the file", async () => {
    const f = queueFile();
    fake.eventScript = [400];
    start({}, undefined, f);
    ask("refused");
    await until(() => lines.some((l) => l.includes("dropped")));
    await until(() => stored(f).length === 0);
  });
});

describe("replies", () => {
  test("a reply to an ask_user becomes a user_reply to the orchestrator only, from user-phone, then is acked", async () => {
    start();
    const q = bus.post({ type: "ask_user", from: "orch", to: "user", text: "Merge?", options: ["yes", "no"] });
    await until(() => fake.allSent().length === 1);
    const seq = fake.allSent()[0]!.seq;
    fake.replies.push({ id: "r1", profile: "main", event_seq: seq, task: "", text: "yes", at: new Date().toISOString() });
    await until(() => fake.acks.includes("r1"));
    const entry = bus.log.read().find((e) => e.kind === "user_reply")!;
    expect(entry).toMatchObject({ from: "user-phone", to: "orch", text: "yes", thread: q.message.id });
    expect(bus.turnEdge("orch").prompt).toContain("The user's reply");
    expect(bus.pendingCount("w1")).toBe(0);
    expect(bus.log.verify().ok).toBe(true);
  });

  test("a reply to a worker's ask goes to the orchestrator, linked to the ask, never to the worker", async () => {
    start();
    const a = ask("Which db?");
    await until(() => fake.allSent().length === 1);
    fake.replies.push({ id: "r2", profile: "main", event_seq: fake.allSent()[0]!.seq, task: "w1", text: "SQLite", at: "" });
    await until(() => fake.acks.includes("r2"));
    const entry = bus.log.read().find((e) => e.kind === "user_reply")!;
    expect(entry.to).toBe("orch");
    expect(entry.meta).toMatchObject({ re: a.message.id });
    expect(bus.pendingCount("w1")).toBe(0);
  });

  test("a free message has no event and also goes to the orchestrator", async () => {
    start();
    fake.replies.push({ id: "r3", profile: "main", event_seq: null, task: "", text: "start a task to fix X", at: "" });
    await until(() => fake.acks.includes("r3"));
    const entry = bus.log.read().find((e) => e.kind === "user_reply")!;
    expect(entry).toMatchObject({ from: "user-phone", to: "orch", text: "start a task to fix X" });
    expect(bus.turnEdge("orch").prompt).toContain("A message from the user");
  });

  test("a repeated reply (ack lost) is posted once", async () => {
    start();
    let failAck = 1;
    const origAck = fake.acks.push.bind(fake.acks);
    fake.acks.push = (...ids: string[]) => (failAck-- > 0 ? 0 : origAck(...ids));
    fake.replies.push({ id: "r4", profile: "main", event_seq: null, task: "", text: "once", at: "" });
    await until(() => fake.acks.includes("r4"));
    expect(bus.log.read().filter((e) => e.kind === "user_reply").length).toBe(1);
  });

  test("no orchestrator yet: the reply is not acked, and it goes in later", async () => {
    bus.unregister("orch");
    start();
    fake.replies.push({ id: "r5", profile: "main", event_seq: null, task: "", text: "hello", at: "" });
    await until(() => lines.some((l) => l.includes("not running")));
    expect(fake.acks).toEqual([]);
    bus.register({ id: "orch", role: "orchestrator" });
    await until(() => fake.acks.includes("r5"));
    expect(bus.log.read().filter((e) => e.kind === "user_reply").length).toBe(1);
  });
});

describe("status and privacy", () => {
  test("a status snapshot goes out at start", async () => {
    start();
    await until(() => fake.statuses.length >= 1);
    expect(fake.statuses[0]).toMatchObject({
      profile: "main",
      tasks: [{ id: "task one", agent_state: "idle", branch: "feat/one", pr: "" }],
      orchestrator: { state: "idle" },
    });
  });

  test("names-only sends no body or options; off sends nothing and takes no replies", async () => {
    start({ remote: "names-only" });
    bus.post({ type: "ask_user", from: "orch", to: "user", text: "secret plan", options: ["a"] });
    await until(() => fake.allSent().length === 1);
    expect(fake.allSent()[0]).toMatchObject({ title: "The orchestrator needs you", body: "", options: [] });
    await handle!.stop();
    fake.events.length = 0;
    fake.statuses.length = 0;
    fake.claims = 0;
    start({ remote: "off" });
    ask("nothing leaves");
    await Bun.sleep(100);
    expect(fake.events.length).toBe(0);
    expect(fake.statuses.length).toBe(0);
    expect(fake.claims).toBe(0);
  });
});

describe("the token", () => {
  test("never in the log lines or in what the relay stores, also on errors", async () => {
    fake.eventScript = [503, 401];
    start();
    ask("hello");
    await until(() => fake.allSent().length >= 3);
    const dump = JSON.stringify({ lines, bus: bus.log.read(), events: fake.allSent(), statuses: fake.statuses });
    expect(dump).not.toContain(TOKEN);
    expect(lines.length).toBeGreaterThan(0);
  });

  test("a wrong token is an error line, not a crash, and the line holds no token", async () => {
    const config = RelayConfigSchema.parse({ enabled: true, url: fake.url, token_env: "TEST_RELAY_TOKEN", status_interval_seconds: 3600, reply_wait_seconds: 1 });
    handle = startRelay({ bus, config, profile: "main", log: (l) => lines.push(l), env: { TEST_RELAY_TOKEN: "wrong-token-value" }, backoff: { base: 5, max: 20 } });
    ask("x");
    await until(() => lines.some((l) => l.includes("401")));
    expect(lines.join("\n")).not.toContain("wrong-token-value");
  });

  test("an http URL for a real host is refused", () => {
    expect(() => startRelay({ bus, config: { ...RelayConfigSchema.parse({}), enabled: true, url: "http://relay.example.com", token_env: "T" }, profile: "p" })).toThrow("https");
  });
});
