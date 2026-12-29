import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelSpec } from "../backend/types";
import { FakeBackend } from "../backend/fake";
import { buildHandover, SessionStore, TurnRecorder, turns, type Entry, type Summarizer } from ".";

const spec: ModelSpec = { key: "sonnet", provider: "anthropic", backend: "claude", model: "claude-sonnet-5-5", auth: { kind: "login" } };
const tmp = () => mkdtempSync(join(tmpdir(), "kmalu-sess-"));

async function run(rec: TurnRecorder, backend: FakeBackend, input: string) {
  rec.user(input);
  for await (const e of backend.send(input)) rec.event(e);
}

describe("session store", () => {
  test("tail reads the end of a long file, and further back until it finds what the caller wants", () => {
    const store = new SessionStore(tmp(), "w1");
    expect(store.tail()).toEqual([]);
    store.append({ type: "tool_call", id: "1", name: "Read", input: { path: "ž.txt" } });
    for (let i = 0; i < 40; i++) store.append({ type: "tool_result", id: "1", output: `${i} ${"ž".repeat(5000)}` });
    const all = store.read();
    const last = store.tail();
    expect(last.length).toBeLessThan(all.length);
    expect(last).toEqual(all.slice(-last.length));
    expect(store.tail((e) => e.type === "tool_call")).toEqual(all);
    expect(store.tail((e) => e.type === "user")).toEqual(all);
  });

  test("records a fake backend's turns as JSONL, joining text pieces", async () => {
    const store = new SessionStore(tmp(), "w1");
    const backend = new FakeBackend(spec, [
      [
        { type: "text", text: "Let me " },
        { type: "text", text: "look." },
        { type: "tool_call", id: "t1", name: "report", input: { msg: "hi" } },
        { type: "tool_result", id: "t1", output: "ok" },
        { type: "text", text: "Done." },
        { type: "turn_end", stopReason: "done" },
      ],
      [{ type: "error", reason: "rate_limit", message: "slow down", willRetry: true }, { type: "error", reason: "quota", message: "used up" }],
    ]);
    const rec = new TurnRecorder(store, spec.key);
    await run(rec, backend, "start");
    await run(rec, backend, "more");
    store.append({ type: "model_switch", from: "sonnet", to: "sol", reason: "quota", text: "kmalu: w1 Sonnet out of quota, now Sol" });

    const lines = readFileSync(store.path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(9);
    const types = store.read().map((e) => e.type);
    expect(types).toEqual(["user", "assistant", "tool_call", "tool_result", "assistant", "turn_end", "user", "turn_end", "model_switch"]);
    const entries = store.read();
    expect(entries[1]).toMatchObject({ type: "assistant", text: "Let me look.", model: "sonnet" });
    expect(entries[7]).toMatchObject({ type: "turn_end", stopReason: "error", error: "quota: used up" });
    for (const e of entries) expect(Date.parse(e.ts)).not.toBeNaN();
  });

  test("a torn last line is skipped; a missing file is empty", () => {
    const store = new SessionStore(tmp(), "w2");
    expect(store.read()).toEqual([]);
    store.append({ type: "user", text: "a" });
    appendFileSync(store.path, '{"ts":"x","type":"assis');
    expect(store.read()).toHaveLength(1);
  });

  test("agent names must be safe file names", () => {
    expect(() => new SessionStore(tmp(), "../x")).toThrow(/bad agent name/);
  });
});

describe("hand-over", () => {
  const history = (): Entry[] => {
    const out: Entry[] = [];
    for (let i = 1; i <= 5; i++) {
      out.push({ ts: "t", type: "user", text: `ask ${i}` });
      out.push({ ts: "t", type: "assistant", text: `answer ${i}` });
      out.push({ ts: "t", type: "turn_end", stopReason: "done" });
    }
    return out;
  };

  test("turns split at user entries", () => {
    expect(turns(history()).map((t) => t.length)).toEqual([3, 3, 3, 3, 3]);
    expect(turns([{ ts: "t", type: "assistant", text: "x" }])).toHaveLength(1);
  });

  test("system prompt + summary of older turns + last N turns", async () => {
    const h = await buildHandover({ systemPrompt: "SYS", entries: history(), lastTurns: 2 });
    expect(h.systemPrompt).toBe("SYS");
    expect(h.recent.map((t) => t[0])).toMatchObject([{ text: "ask 4" }, { text: "ask 5" }]);
    expect(h.summary).toBe("Earlier requests in this session:\n- ask 1\n- ask 2\n- ask 3");
    expect(h.context).toContain("## Summary");
    expect(h.context).toContain("User: ask 5\nAssistant: answer 5");
    expect(h.context).not.toContain("answer 3");
  });

  test("the summarize hook gets only the older entries", async () => {
    const seen: Entry[][] = [];
    const summarizer: Summarizer = { summarize: async (older) => (seen.push(older), "SUMMARY") };
    const h = await buildHandover({ systemPrompt: "S", entries: history(), lastTurns: 4, summarizer });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.map((e) => (e.type === "user" ? e.text : e.type))).toEqual(["ask 1", "assistant", "turn_end"]);
    expect(h.summary).toBe("SUMMARY");
  });

  test("no older turns: no summary, the hook is not called", async () => {
    const summarizer: Summarizer = { summarize: async () => { throw new Error("not expected"); } };
    const h = await buildHandover({ systemPrompt: "S", entries: history(), lastTurns: 10, summarizer });
    expect(h.summary).toBe("");
    expect(h.recent).toHaveLength(5);
    expect(h.context).not.toContain("## Summary");
  });

  test("long tool output is clipped in the hand-over", async () => {
    const entries: Entry[] = [
      { ts: "t", type: "user", text: "go" },
      { ts: "t", type: "tool_result", id: "1", output: "x".repeat(5000), isError: true },
    ];
    const h = await buildHandover({ systemPrompt: "S", entries });
    expect(h.context).toContain("Tool result (1) [error]: ");
    expect(h.context).toContain("[3000 more chars]");
  });
});
