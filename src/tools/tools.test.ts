import { beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Role } from "../backend/types";
import { Bus, HashLog, type BusEvent } from "../bus";
import { FakeHost } from "./fake-host";
import { OutwardGuard, type OutwardMode } from "./guard";
import { createToolServer } from "./server";
import type { ScriptToolSpec } from "./types";

let bus: Bus;
let host: FakeHost;
let events: BusEvent[];
let guard: OutwardGuard;
const clients: Client[] = [];

const echo = join(import.meta.dir, "fixtures", "echo-tool.ts");
const scriptTools: ScriptToolSpec[] = [
  {
    name: "greet",
    role: ["orchestrator", "worker"],
    command: ["bun", echo],
    schema: { type: "object", properties: { name: { type: "string" }, fail: { type: "boolean" } }, required: ["name"], additionalProperties: false },
  },
  { name: "send_mail", role: "orchestrator", command: ["bun", echo], outward: true, schema: { type: "object", properties: { name: { type: "string" } } } },
];

async function connect(role: Role, agentId: string, mode: OutwardMode = "allow") {
  guard = new OutwardGuard(bus, mode);
  const server = createToolServer({ role, agentId, bus, host, scriptTools, guard });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0]!.text, isError: !!r.isError };
  };
  return { client, call };
}

beforeEach(() => {
  events = [];
  host = new FakeHost();
  bus = new Bus({ log: new HashLog(join(mkdtempSync(join(tmpdir(), "kmalu-tools-")), "m.jsonl")), onEvent: (e) => events.push(e) });
  bus.register({ id: "orch", role: "orchestrator" });
  bus.register({ id: "w1", role: "worker", task: "one" });
  bus.register({ id: "w2", role: "worker", task: "two" });
  bus.register({ id: "r1", role: "reviewer" });
});

const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();

describe("tool sets", () => {
  test("orchestrator tools, and none of them is a shell or an edit tool", async () => {
    const { client } = await connect("orchestrator", "orch");
    const list = await names(client);
    expect(list).toEqual(
      // plan_save writes only the plan file of planning mode (a .md in the workspace), nothing else.
      ["answer", "ask_user", "gh_read", "greet", "demand", "intake_list", "lgtm", "log", "order", "peers", "plan_done", "plan_save", "plan_start", "queue_add", "queue_list", "queue_move", "restart_daemon", "review_run", "send_mail", "task_close", "task_start", "task_status", "workspace_read"].sort(),
    );
    for (const n of list) expect(n).not.toMatch(/shell|bash|exec|edit|write|patch|command|terminal/i);
  });

  test("worker tools", async () => {
    const { client, call } = await connect("worker", "w1");
    expect(await names(client)).toEqual(["ask", "claim", "git_fetch", "greet", "inbox", "msg", "peers", "release", "report", "request_grant", "review_run", "ship"].sort());
    await call("git_fetch");
    await call("git_fetch", { target: "origin/release" });
    expect(host.calls).toEqual([
      { method: "gitFetch", input: { caller: "w1" } },
      { method: "gitFetch", input: { caller: "w1", target: "origin/release" } },
    ]);
  });

  test("reviewer tools: report only", async () => {
    const { client } = await connect("reviewer", "r1");
    expect(await names(client)).toEqual(["report"]);
  });

  test("a tool of another role is unknown", async () => {
    const { call } = await connect("worker", "w1");
    expect(await call("order", { to: "w2", text: "x" })).toMatchObject({ isError: true });
  });

  test("every tool has an object input schema", async () => {
    const { client } = await connect("orchestrator", "orch");
    for (const t of (await client.listTools()).tools) expect(t.inputSchema.type).toBe("object");
  });
});

describe("work queue tools", () => {
  test("queue_add, queue_move, queue_list and task_start queue reach the host", async () => {
    const orch = await connect("orchestrator", "orch");
    const source = { kind: "issue", url: "https://github.com/acme/app/issues/3", repo: "acme/app", number: 3 };
    expect(await orch.call("queue_add", { project: "demo", title: "Fix login", source, state: "next" })).toEqual({ text: "added q1: Fix login", isError: false });
    expect((await orch.call("queue_move", { id: "q1", state: "done", before: "q2" })).text).toBe("moved q1");
    expect((await orch.call("queue_list", { state: "next", project: "demo" })).text).toBe("the queue is empty");
    await orch.call("task_start", { project: "demo", brief: "b", queue: "q1" });
    expect(host.calls.map((c) => [c.method, c.input])).toEqual([
      ["queueAdd", { project: "demo", title: "Fix login", source, state: "next" }],
      ["queueMove", { id: "q1", state: "done", before: "q2" }],
      ["queueList", { state: "next", project: "demo" }],
      ["taskStart", expect.objectContaining({ project: "demo", brief: "b", queue: "q1" })],
    ]);
  });

  test("bad queue input is refused before the host", async () => {
    const orch = await connect("orchestrator", "orch");
    expect((await orch.call("queue_add", { project: "demo", title: "" })).isError).toBe(true);
    expect((await orch.call("queue_add", { project: "demo", title: "x", state: "working" })).isError).toBe(true);
    expect((await orch.call("queue_add", { project: "demo", title: "x", source: { kind: "mail" } })).isError).toBe(true);
    expect((await orch.call("queue_move", { id: "q1", state: "later" })).isError).toBe(true);
    expect((await orch.call("queue_list", { state: "soon" })).isError).toBe(true);
    expect(host.calls).toEqual([]);
    const worker = await connect("worker", "w1");
    expect((await worker.call("queue_add", { project: "demo", title: "x" })).isError).toBe(true);
  });
});

describe("messages through the tools", () => {
  test("two workers message each other", async () => {
    const w1 = await connect("worker", "w1");
    const w2 = await connect("worker", "w2");
    expect((await w1.call("msg", { to: "w2", text: "api changed" })).text).toContain("sent to w2");
    const inbox = await w2.call("inbox");
    expect(inbox.text).toContain("api changed");
    expect(inbox.text).toContain("from w1");
    expect((await w2.call("inbox")).text).toBe("no new messages");
  });

  test("the loop guard stops message 21 and says so", async () => {
    const w1 = await connect("worker", "w1");
    for (let i = 0; i < 20; i++) await w1.call("msg", { to: "w2", text: `m${i}` });
    const r = await w1.call("msg", { to: "w2", text: "m20" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("loop guard");
  });

  test("a worker asks, the orchestrator answers, the worker unblocks", async () => {
    const w1 = await connect("worker", "w1");
    const orch = await connect("orchestrator", "orch");
    bus.turnStart("w1");
    const pending = w1.call("ask", { kind: "question", text: "which port?" });
    await Bun.sleep(20);
    expect(bus.state("w1")).toBe("waiting_ask");
    const ask = events.find((e) => e.type === "ask");
    if (ask?.type !== "ask") throw new Error("no ask event");
    expect((await orch.call("answer", { ask_id: ask.message.id, text: "8080" })).text).toContain("sent to w1");
    const r = await pending;
    expect(r.text).toContain("8080");
    expect(bus.state("w1")).toBe("working");
  });

  test("a non-blocking ask returns at once", async () => {
    const w1 = await connect("worker", "w1");
    const r = await w1.call("ask", { kind: "question", text: "later?", nonblocking: true });
    expect(r.text).toContain("Keep working");
  });

  test("urgent order triggers the hook through the tool", async () => {
    const urgent: string[] = [];
    bus = new Bus({ log: bus.log, onUrgent: (id) => urgent.push(id) });
    bus.register({ id: "orch", role: "orchestrator" });
    bus.register({ id: "w1", role: "worker" });
    bus.turnStart("w1");
    const orch = await connect("orchestrator", "orch");
    expect((await orch.call("order", { to: "w1", text: "stop", urgent: true })).text).toContain("urgent");
    expect(urgent).toEqual(["w1"]);
    expect(bus.inbox("w1")[0]).toMatchObject({ type: "order", urgent: true });
  });

  test("claim conflict warns with the owner; peers shows claims", async () => {
    const w1 = await connect("worker", "w1");
    const w2 = await connect("worker", "w2");
    await w1.call("claim", { paths: ["src/db"] });
    const r = await w2.call("claim", { paths: ["src/db/schema.ts"] });
    expect(r.text).toContain("claimed by w1");
    const peers = JSON.parse((await w2.call("peers")).text) as { id: string; claims: string[] }[];
    expect(peers.find((p) => p.id === "w1")?.claims).toEqual(["src/db"]);
    expect((await w1.call("release")).text).toContain("all");
  });

  test("report done wakes the orchestrator", async () => {
    const w1 = await connect("worker", "w1");
    await w1.call("report", { kind: "done", text: "finished" });
    expect(events).toContainEqual({ type: "wake", agent: "orch", reason: "done" });
  });

  test("a reviewer's report is an event for the daemon, not a wake for the orchestrator", async () => {
    const r1 = await connect("reviewer", "r1");
    await r1.call("report", { kind: "done", text: "2 findings" });
    expect(events.some((e) => e.type === "report" && e.message.from === "r1")).toBe(true);
    expect(events.some((e) => e.type === "wake")).toBe(false);
  });

  test("ask_user takes 3 options at most; the log tool verifies", async () => {
    const orch = await connect("orchestrator", "orch");
    expect((await orch.call("ask_user", { question: "go?", options: ["a", "b", "c", "d"] })).isError).toBe(true);
    expect((await orch.call("ask_user", { question: "go?", options: ["a", "b"] })).text).toContain("asked the user");
    expect((await orch.call("log", { verify: true })).text).toContain("log ok: 1");
    expect((await orch.call("log", { tail: 5 })).text).toContain("ask_user orch -> user");
  });

  test("bad input is an error with a reason", async () => {
    const w1 = await connect("worker", "w1");
    const r = await w1.call("report", { kind: "bogus", text: "" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("bad input for report");
  });
});

describe("host tools", () => {
  test("task_start and friends call the host", async () => {
    const orch = await connect("orchestrator", "orch");
    expect((await orch.call("task_start", { project: "client-a", brief: "fix it", type: "build", read_only: true })).text).toContain("started");
    expect(host.calls[0]).toEqual({ method: "taskStart", input: { project: "client-a", brief: "fix it", type: "build", model: undefined, id: undefined, readOnly: true } });
    expect((await orch.call("task_close", { id: "t1" })).text).toBe("closed t1");
    expect((await orch.call("task_status")).text).toContain("status all");
    expect((await orch.call("gh_read", { kind: "pr", action: "view", number: 5 })).text).toBe("gh pr view 5");
    expect((await orch.call("task_start", { project: "x", brief: "y", type: "weird" })).isError).toBe(true);
  });

  test("intake_list calls the host with its filters", async () => {
    const orch = await connect("orchestrator", "orch");
    expect((await orch.call("intake_list", { project: "app", kind: "pr" })).text).toBe("intake app pr");
    expect(host.calls.at(-1)).toEqual({ method: "intakeList", input: { project: "app", kind: "pr" } });
    expect((await orch.call("intake_list", { kind: "commit" })).isError).toBe(true);
  });

  test("restart_daemon works only when the host says the user said restart, and only for the orchestrator", async () => {
    const orch = await connect("orchestrator", "orch");
    const no = await orch.call("restart_daemon");
    expect(no.isError).toBe(true);
    expect(no.text).toContain('has not said "restart"');
    expect(host.calls.some((c) => c.method === "restartDaemon")).toBe(false);
    host.restartOk = true;
    expect((await orch.call("restart_daemon")).text).toBe("restarting");
    expect(host.calls.filter((c) => c.method === "restartDaemon")).toHaveLength(1);

    for (const [role, id] of [["worker", "w1"], ["reviewer", "r1"]] as const) {
      const other = await connect(role, id);
      expect((await other.call("restart_daemon")).isError).toBe(true);
    }
    expect(host.calls.filter((c) => c.method === "restartDaemon")).toHaveLength(1);
  });

  test("lgtm works only when the host says the user approved that PR number", async () => {
    const orch = await connect("orchestrator", "orch");
    const no = await orch.call("lgtm", { pr: 12 });
    expect(no.isError).toBe(true);
    expect(host.calls.some((c) => c.method === "lgtm")).toBe(false);
    host.approved.add(12);
    expect((await orch.call("lgtm", { pr: 13 })).isError).toBe(true);
    expect((await orch.call("lgtm", { pr: 12 })).text).toContain("12");
  });

  test("review_run passes the caller", async () => {
    const w1 = await connect("worker", "w1");
    await w1.call("review_run", { pr: 7 });
    expect(host.calls.at(-1)).toMatchObject({ method: "reviewRun", input: { caller: "w1", role: "worker", pr: 7 } });
  });
});

describe("script tools", () => {
  test("runs the command with the input on stdin and returns stdout", async () => {
    const w1 = await connect("worker", "w1");
    expect((await w1.call("greet", { name: "Ann" })).text).toBe("hello Ann as worker\n");
  });

  test("validates the input with the JSON schema, before running", async () => {
    const w1 = await connect("worker", "w1");
    const r = await w1.call("greet", { name: 5 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("bad input for greet");
    expect((await w1.call("greet", { name: "a", extra: 1 })).isError).toBe(true);
    expect((await w1.call("greet", {})).isError).toBe(true);
  });

  test("a failing script is an error with its stderr", async () => {
    const w1 = await connect("worker", "w1");
    const r = await w1.call("greet", { name: "a", fail: true });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("asked to fail");
  });

  test("a clash with a built-in name is refused", () => {
    expect(() =>
      createToolServer({ role: "worker", agentId: "w1", bus, host, guard: new OutwardGuard(bus), scriptTools: [{ name: "report", role: "worker", command: ["true"] }] }),
    ).toThrow("clashes");
  });
});

describe("guards.outward_actions", () => {
  test('"ask": an outward tool waits for the user and raises an ask_user', async () => {
    const orch = await connect("orchestrator", "orch", "ask");
    const r = await orch.call("send_mail", { name: "x" });
    expect(r.text).toContain("waiting for the user");
    expect(r.isError).toBeFalsy();
    const asks = events.filter((e) => e.type === "ask_user");
    expect(asks).toHaveLength(1);
    // A second try does not ask again.
    expect((await orch.call("send_mail", { name: "x" })).text).toContain("waiting for the user");
    expect(events.filter((e) => e.type === "ask_user")).toHaveLength(1);
    // The user says yes: the same call goes through once.
    const ask = asks[0];
    if (ask?.type !== "ask_user") throw new Error();
    expect(guard.approve(ask.message.id)).toBe(true);
    expect((await orch.call("send_mail", { name: "x" })).text).toContain("hello x");
    expect((await orch.call("send_mail", { name: "x" })).text).toContain("waiting for the user");
  });

  test('"allow": the outward tool runs', async () => {
    const orch = await connect("orchestrator", "orch", "allow");
    expect((await orch.call("send_mail", { name: "x" })).text).toContain("hello x");
  });

  test("non-outward tools are not held", async () => {
    const orch = await connect("orchestrator", "orch", "ask");
    expect((await orch.call("greet", { name: "x" })).text).toContain("hello x");
  });
});
