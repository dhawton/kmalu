import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bus, LoopGuardError, PEER_LIMIT_PER_HOUR, type BusEvent } from "./bus";
import { HashLog } from "./log";

let clock = 1_800_000_000_000;
let bus: Bus;
let events: BusEvent[];
let urgent: string[];

function make(dir = mkdtempSync(join(tmpdir(), "kmalu-bus-"))) {
  events = [];
  urgent = [];
  const b = new Bus({
    log: new HashLog(join(dir, "messages.jsonl")),
    onEvent: (e) => events.push(e),
    onUrgent: (id) => urgent.push(id),
    now: () => clock,
  });
  b.register({ id: "orch", role: "orchestrator" });
  b.register({ id: "w1", role: "worker", task: "task one", branch: "feat/one" });
  b.register({ id: "w2", role: "worker", task: "task two", branch: "feat/two" });
  return b;
}

beforeEach(() => {
  bus = make();
});

const order = (to: string, text: string, urgent = false) =>
  bus.post({ type: "order", from: "orch", to, text, urgent });
const msg = (from: string, to: string, text: string) => bus.post({ type: "msg", from, to, text });

describe("peer messages", () => {
  test("two workers message each other; delivery waits for the turn edge", () => {
    bus.turnStart("w1");
    bus.turnStart("w2");
    msg("w1", "w2", "I changed the API shape: see src/api.ts");
    expect(bus.pendingCount("w2")).toBe(1);
    // w2 is working: nothing is pushed, and no wake event.
    expect(events.some((e) => e.type === "wake")).toBe(false);
    bus.post({ type: "report", from: "w2", to: "orch", kind: "progress", text: "going on" });
    const edge = bus.turnEdge("w2");
    expect(edge.prompt).toContain("peer message");
    expect(edge.prompt).toContain("I changed the API shape");
    expect(edge.prompt).toContain("not an order");
    msg("w2", "w1", "thanks, will adapt");
    expect(bus.inbox("w1")[0]?.text).toBe("thanks, will adapt");
    expect(bus.pendingCount("w2")).toBe(0);
  });

  test("a message to an idle agent wakes it", () => {
    msg("w1", "w2", "hello");
    expect(events).toContainEqual({ type: "wake", agent: "w2", reason: "msg" });
  });

  test("@all reaches every other worker, not the sender or the orchestrator", () => {
    const r = msg("w1", "@all", "heads up");
    expect(r.delivered).toEqual(["w2"]);
    expect(bus.pendingCount("orch")).toBe(0);
  });

  test("the peer message is in the status events, not queued for the orchestrator", () => {
    msg("w1", "w2", "x");
    expect(events.some((e) => e.type === "peer_msg")).toBe(true);
    expect(bus.pendingCount("orch")).toBe(0);
  });

  test("unknown receiver and self are errors", () => {
    expect(() => msg("w1", "nope", "x")).toThrow("no worker");
    expect(() => msg("w1", "w1", "x")).toThrow("yourself");
    expect(() => msg("w1", "orch", "x")).toThrow("no worker");
  });

  test("loop guard stops message 21 of one pair, within the hour only", () => {
    for (let i = 0; i < PEER_LIMIT_PER_HOUR; i++) msg("w1", "w2", `m${i}`);
    expect(() => msg("w1", "w2", "m20")).toThrow(LoopGuardError);
    // Another pair is not affected, and the other direction counts on its own.
    expect(msg("w2", "w1", "back").delivered).toEqual(["w1"]);
    // After an hour the pair may talk again.
    clock += 3600_001;
    expect(msg("w1", "w2", "later").delivered).toEqual(["w2"]);
  });

  test("loop guard on @all skips the pair that is over and warns", () => {
    for (let i = 0; i < PEER_LIMIT_PER_HOUR; i++) msg("w1", "w2", `m${i}`);
    bus.register({ id: "w3", role: "worker" });
    const r = msg("w1", "@all", "wide");
    expect(r.delivered).toEqual(["w3"]);
    expect(r.warnings[0]).toContain("w2");
  });

  test("the guard counts also after a restart (seeded from the log)", () => {
    const dir = mkdtempSync(join(tmpdir(), "kmalu-bus-"));
    bus = make(dir);
    for (let i = 0; i < PEER_LIMIT_PER_HOUR; i++) msg("w1", "w2", `m${i}`);
    bus = make(dir);
    expect(() => msg("w1", "w2", "again")).toThrow(LoopGuardError);
  });
});

describe("ask and answer", () => {
  test("a blocking ask waits; the orchestrator's answer unblocks it", async () => {
    bus.turnStart("w1");
    const ask = bus.post({ type: "ask", from: "w1", to: "orch", kind: "question", text: "which db?", nonblocking: false });
    expect(bus.state("w1")).toBe("waiting_ask");
    // The orchestrator is woken at once.
    expect(events).toContainEqual({ type: "wake", agent: "orch", reason: "ask" });
    expect(events.some((e) => e.type === "ask")).toBe(true);
    let got: string | undefined;
    const waiting = bus.waitAnswer(ask.message.id).then((a) => (got = a?.text));
    await Promise.resolve();
    expect(got).toBeUndefined();

    const prompt = bus.turnEdge("orch").prompt!;
    expect(prompt).toContain("which db?");
    expect(prompt).toContain(`ask_id ${ask.message.id}`);
    bus.post({ type: "answer", from: "orch", to: "w1", text: "use sqlite", re: ask.message.id });
    await waiting;
    expect(got).toBe("use sqlite");
    expect(bus.state("w1")).toBe("working");
    // The answer went to the waiting tool call, not into the queue a second time.
    expect(bus.pendingCount("w1")).toBe(0);
  });

  test("an answer that comes before waitAnswer is not lost", async () => {
    const ask = bus.post({ type: "ask", from: "w1", to: "orch", kind: "blocked", text: "stuck", nonblocking: false });
    bus.post({ type: "answer", from: "orch", to: "w1", text: "try X", re: ask.message.id });
    expect((await bus.waitAnswer(ask.message.id))?.text).toBe("try X");
  });

  test("a non-blocking ask lets the worker go on; the answer comes at the turn edge", () => {
    bus.turnStart("w1");
    const ask = bus.post({ type: "ask", from: "w1", to: "orch", kind: "question", text: "naming?", nonblocking: true });
    expect(bus.state("w1")).toBe("working");
    bus.post({ type: "answer", from: "orch", to: "w1", text: "snake_case", re: ask.message.id });
    expect(bus.turnEdge("w1").prompt).toContain("snake_case");
  });

  test("an aborted wait turns the ask non-blocking; the answer is queued", async () => {
    const ask = bus.post({ type: "ask", from: "w1", to: "orch", kind: "question", text: "q", nonblocking: false });
    const ctl = new AbortController();
    const p = bus.waitAnswer(ask.message.id, ctl.signal);
    ctl.abort();
    expect(await p).toBeNull();
    expect(bus.state("w1")).toBe("working");
    bus.post({ type: "answer", from: "orch", to: "w1", text: "late", re: ask.message.id });
    expect(bus.pendingCount("w1")).toBe(1);
  });

  test("answer rules: wrong sender, unknown ask, wrong receiver, double answer", () => {
    const ask = bus.post({ type: "ask", from: "w1", to: "orch", kind: "question", text: "q", nonblocking: true });
    expect(() => bus.post({ type: "answer", from: "w2", to: "w1", text: "x", re: ask.message.id })).toThrow("orchestrator");
    expect(() => bus.post({ type: "answer", from: "orch", to: "w1", text: "x", re: "m-nope" })).toThrow("unknown ask");
    expect(() => bus.post({ type: "answer", from: "orch", to: "w2", text: "x", re: ask.message.id })).toThrow("not w2");
    bus.post({ type: "answer", from: "orch", to: "w1", text: "ok", re: ask.message.id });
    expect(() => bus.post({ type: "answer", from: "orch", to: "w1", text: "again", re: ask.message.id })).toThrow("already");
  });

  test("the answer keeps the thread of the ask", () => {
    const ask = bus.post({ type: "ask", from: "w1", to: "orch", kind: "question", text: "q", nonblocking: true });
    const ans = bus.post({ type: "answer", from: "orch", to: "w1", text: "a", re: ask.message.id });
    expect(ans.message.thread).toBe(ask.message.id);
  });
});

describe("orders and urgent", () => {
  test("an order waits for the turn edge", () => {
    bus.turnStart("w1");
    order("w1", "also update the docs");
    expect(urgent).toEqual([]);
    expect(bus.turnEdge("w1").prompt).toContain("also update the docs");
  });

  test("an urgent order calls onUrgent for a working agent, not for an idle one", () => {
    bus.turnStart("w1");
    order("w1", "stop and look at this", true);
    expect(urgent).toEqual(["w1"]);
    order("w2", "urgent but idle", true); // w2 is idle: it is woken instead
    expect(urgent).toEqual(["w1"]);
    expect(events).toContainEqual({ type: "wake", agent: "w2", reason: "order" });
    const p = bus.turnEdge("w1").prompt!;
    expect(p).toContain("URGENT");
  });

  test("urgent @all interrupts every working worker", () => {
    bus.turnStart("w1");
    bus.turnStart("w2");
    order("@all", "freeze", true);
    expect(urgent.sort()).toEqual(["w1", "w2"]);
  });

  test("only the orchestrator orders", () => {
    expect(() => bus.post({ type: "order", from: "w1", to: "w2", text: "x", urgent: false })).toThrow("orchestrator");
  });
});

describe("reports, reminders and state", () => {
  test("done wakes the orchestrator; progress goes into the status view only", () => {
    bus.turnStart("w1");
    bus.post({ type: "report", from: "w1", to: "orch", kind: "progress", text: "halfway" });
    expect(bus.pendingCount("orch")).toBe(0);
    expect(bus.peers().find((p) => p.id === "w1")?.lastProgress?.text).toBe("halfway");
    bus.post({ type: "report", from: "w1", to: "orch", kind: "done", text: "finished" });
    expect(bus.pendingCount("orch")).toBe(1);
    expect(events).toContainEqual({ type: "wake", agent: "orch", reason: "done" });
  });

  test("a turn that ends with no report or ask gets one reminder, then the orchestrator is told", () => {
    bus.turnStart("w1");
    const first = bus.turnEdge("w1");
    expect(first.prompt).toContain("no `report` and no `ask`");
    expect(bus.state("w1")).toBe("working");
    expect(events.some((e) => e.type === "stopped_without_report")).toBe(false);

    const second = bus.turnEdge("w1");
    expect(second.prompt).toBeNull();
    expect(bus.state("w1")).toBe("idle");
    expect(events).toContainEqual({ type: "stopped_without_report", agent: "w1" });
    expect(bus.inbox("orch")[0]?.text).toContain("w1 stopped without");
  });

  test("a report after the reminder clears it", () => {
    bus.turnStart("w1");
    bus.turnEdge("w1"); // reminder
    bus.post({ type: "report", from: "w1", to: "orch", kind: "done", text: "ok" });
    expect(bus.turnEdge("w1").prompt).toBeNull();
    expect(events.some((e) => e.type === "stopped_without_report")).toBe(false);
  });

  test("the orchestrator gets no reminder", () => {
    bus.turnStart("orch");
    expect(bus.turnEdge("orch").prompt).toBeNull();
  });

  test("states: working, waiting_ask, waiting_dialog, idle, failed", () => {
    expect(bus.state("w1")).toBe("idle");
    bus.turnStart("w1");
    expect(bus.state("w1")).toBe("working");
    bus.setState("w1", "waiting_dialog", "permission");
    expect(bus.state("w1")).toBe("waiting_dialog");
    bus.setState("w1", "failed", "crash");
    expect(bus.turnEdge("w1").prompt).toBeNull();
    expect(bus.state("w1")).toBe("failed");
    expect(events.filter((e) => e.type === "state").length).toBeGreaterThanOrEqual(3);
  });
});

describe("claims and peers", () => {
  test("a claim on a path someone else holds warns with the owner", () => {
    const a = bus.post({ type: "claim", from: "w1", to: "@all", text: "api", paths: ["src/api"] });
    expect(a.warnings).toEqual([]);
    const b = bus.post({ type: "claim", from: "w2", to: "@all", text: "client", paths: ["src/api/client.ts", "docs"] });
    expect(b.warnings).toHaveLength(1);
    expect(b.warnings[0]).toContain("w1");
    expect(b.warnings[0]).toContain("src/api/client.ts");
    // Not a prefix of each other: no conflict.
    expect(bus.post({ type: "claim", from: "w2", to: "@all", text: "x", paths: ["src/api2"] }).warnings).toEqual([]);
  });

  test("release frees paths; checkEdit warns the editor", () => {
    bus.post({ type: "claim", from: "w1", to: "@all", text: "x", paths: ["./src/a.ts"] });
    expect(bus.checkEdit("w2", "src/a.ts")[0]).toContain("w1");
    expect(bus.checkEdit("w1", "src/a.ts")).toEqual([]);
    bus.post({ type: "release", from: "w1", to: "@all", text: "x", paths: [] });
    expect(bus.checkEdit("w2", "src/a.ts")).toEqual([]);
  });

  test("peers shows task, branch, changed files and claims", () => {
    bus.setChangedFiles("w1", ["src/a.ts"]);
    bus.post({ type: "claim", from: "w1", to: "@all", text: "x", paths: ["src/a.ts"] });
    const p = bus.peers();
    expect(p.map((x) => x.id)).toEqual(["w1", "w2"]);
    expect(p[0]).toMatchObject({ task: "task one", branch: "feat/one", changedFiles: ["src/a.ts"], claims: ["src/a.ts"], state: "idle" });
  });

  test("unregister drops claims", () => {
    bus.post({ type: "claim", from: "w1", to: "@all", text: "x", paths: ["a"] });
    bus.unregister("w1");
    expect(bus.checkEdit("w2", "a")).toEqual([]);
  });
});

describe("the user", () => {
  test("ask_user and the reply go through the orchestrator only", () => {
    const q = bus.post({ type: "ask_user", from: "orch", to: "user", text: "merge?", options: ["yes", "no"] });
    expect(events.some((e) => e.type === "ask_user")).toBe(true);
    expect(() => bus.post({ type: "user_reply", from: "user", to: "w1", text: "yes", re: q.message.id })).toThrow("orchestrator");
    const r = bus.post({ type: "user_reply", from: "user", to: "orch", text: "yes", re: q.message.id });
    expect(r.message.thread).toBe(q.message.id);
    expect(bus.turnEdge("orch").prompt).toContain("The user's reply");
    expect(() => bus.post({ type: "user_reply", from: "w1", to: "orch", text: "x", re: q.message.id })).toThrow("the user");
    expect(() => bus.post({ type: "ask_user", from: "orch", to: "user", text: "q", options: ["1", "2", "3", "4"] })).toThrow("3");
  });
});

describe("log", () => {
  test("every message is in the log with full text, and the log verifies", () => {
    const long = "x".repeat(5000);
    order("w1", long, true);
    msg("w1", "w2", "hi");
    const ask = bus.post({ type: "ask", from: "w1", to: "orch", kind: "escalation", text: "help", nonblocking: false });
    bus.post({ type: "answer", from: "orch", to: "w1", text: "ok", re: ask.message.id });
    bus.post({ type: "report", from: "w1", to: "orch", kind: "progress", text: "p" });
    bus.post({ type: "claim", from: "w1", to: "@all", text: "c", paths: ["a"] });
    const entries = bus.log.read();
    expect(entries.map((e) => e.kind)).toEqual(["order", "msg", "ask", "answer", "report", "claim"]);
    expect(entries[0]).toMatchObject({ text: long, from: "orch", to: "w1", meta: { urgent: true } });
    expect(entries[2]).toMatchObject({ meta: { kind: "escalation", nonblocking: false } });
    expect(entries.every((e) => e.id && e.thread && e.at)).toBe(true);
    expect(bus.log.verify()).toMatchObject({ ok: true, count: 6 });
  });

  test("a tampered log fails verify", () => {
    order("w1", "do A");
    order("w1", "do B");
    const lines = Bun.file(bus.log.path).text();
    return lines.then(async (t) => {
      await Bun.write(bus.log.path, t.replace("do A", "do Z"));
      expect(bus.log.verify().ok).toBe(false);
    });
  });
});

test("grant proposals wake only the orchestrator and share the hourly message limit across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "grant-bus-"));
  const first = make(dir);
  expect(() => first.grantProposal("orch", "no")).toThrow("only a worker");
  for (let i = 0; i < PEER_LIMIT_PER_HOUR; i++) first.grantProposal("w1", "request");
  expect(first.pendingCount("orch")).toBe(PEER_LIMIT_PER_HOUR);
  expect(first.pendingCount("w2")).toBe(0);
  expect(first.openAsks()).toHaveLength(0);
  expect(() => make(dir).grantProposal("w1", "another")).toThrow(LoopGuardError);
});
