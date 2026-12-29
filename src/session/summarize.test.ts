import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBackend } from "../backend/fake";
import type { BackendEvent, ModelSpec } from "../backend/types";
import { makeConfig, workOnly } from "../testing/config";
import { buildHandover, ModelSummarizer, normalizeSummary, redactEntries, SessionStore, SUMMARY_SECTIONS, turns, type Entry } from ".";

const GOOD = SUMMARY_SECTIONS.map((s) => `## ${s}\n- ${s} text`).join("\n\n");
const say = (text: string): BackendEvent[] => [{ type: "text", text }, { type: "turn_end", stopReason: "done" }];
const fail: BackendEvent[] = [{ type: "error", reason: "quota", message: "used up" }];

function fixture(replies: Record<string, BackendEvent[]>, config = workOnly(), keepTurns = 2) {
  const made: FakeBackend[] = [];
  const makeBackend = (spec: ModelSpec) => {
    const b = new FakeBackend(spec, [replies[spec.key] ?? fail]);
    made.push(b);
    return b;
  };
  const summarizer = new ModelSummarizer({ config, makeBackend, keepTurns, project: "client-b" });
  const store = new SessionStore(mkdtempSync(join(tmpdir(), "kmalu-sum-")), "w1");
  return { made, summarizer, store };
}

function fill(store: SessionStore, n: number, size = 40) {
  const base = store.read().filter((e) => e.type === "user").length;
  for (let i = base + 1; i <= base + n; i++) {
    store.append({ type: "user", text: `ask ${i} ${"x".repeat(size)}` });
    store.append({ type: "assistant", text: `answer ${i}` });
    store.append({ type: "turn_end", stopReason: "done" });
  }
}

describe("summary format", () => {
  test("needs all six headings in order", () => {
    expect(normalizeSummary(`Sure!\n${GOOD}`)).toBe(GOOD);
    expect(normalizeSummary("## Goal\nx")).toBeUndefined();
    const swapped = GOOD.replace("## Decisions", "## Tmp").replace("## Open questions", "## Decisions").replace("## Tmp", "## Open questions");
    expect(normalizeSummary(swapped)).toBeUndefined();
  });
});

describe("model summarizer", () => {
  test("reports each summary model turn for the usage log, a failed one too", async () => {
    const usage = { inputTokens: 900, outputTokens: 80 };
    const seen: { agent: string; key: string; stop: string; usage?: unknown }[] = [];
    const replies: Record<string, BackendEvent[]> = { haiku: [{ type: "text", text: GOOD }, { type: "turn_end", stopReason: "done", usage }] };
    const summarizer = new ModelSummarizer({
      config: workOnly(), keepTurns: 2, makeBackend: (spec) => new FakeBackend(spec, [replies[spec.key] ?? fail]),
      onUsage: (agent, turn) => seen.push({ agent, key: turn.spec.key, stop: turn.stop, usage: turn.usage }),
    });
    const store = new SessionStore(mkdtempSync(join(tmpdir(), "kmalu-sum-")), "w1");
    fill(store, 6, 10);
    expect(await summarizer.ensure(store, { force: true })).toMatchObject({ model: "haiku" });
    expect(seen.at(-1)).toEqual({ agent: "w1", key: "haiku", stop: "done", usage });
    for (const s of seen.slice(0, -1)) expect(s).toMatchObject({ agent: "w1", stop: "error" });
  });

  test("stays quiet under the limit, summarizes at it, covers the older turns", async () => {
    const { summarizer, store, made } = fixture({ haiku: say(GOOD) });
    fill(store, 5, 10);
    expect(await summarizer.ensure(store, { modelKey: "sonnet" })).toBeUndefined();
    expect(made).toHaveLength(0);

    store.append({ type: "user", text: "big ask " + "y".repeat(4 * 60_000) });
    fill(store, 2, 10);
    const s = await summarizer.ensure(store, { modelKey: "sonnet" });
    expect(s).toMatchObject({ covers: 6, model: "haiku", dropped: 0 }); // 8 turns, keep 2
    expect(s!.text).toContain("## Next step");
    expect(store.readSummary()).toEqual(s);
    // the summary model saw turns 1-4, not the last two
    expect(made[0]!.inputs[0]).toContain("ask 4");
    expect(made[0]!.inputs[0]).not.toContain("ask 7");
    expect(made[0]!.starts[0]!.systemPrompt).toContain("## Next step");
    expect(made[0]!.starts[0]!.mcpServers).toEqual([]);
    expect(made[0]!.stopped).toBe(true);
  });

  test("the roster can set a lower limit per model", async () => {
    const config = makeConfig({ providers: ["openai", "anthropic"], projects: { "client-b": { folder: "/tmp" } }, models: { roster: { sonnet: { summary_at_tokens: 100 } } } });
    const { summarizer, store } = fixture({ haiku: say(GOOD) }, config);
    fill(store, 6, 200);
    expect(summarizer.limitTokens("sonnet")).toBe(100);
    expect(await summarizer.ensure(store, { modelKey: "sonnet" })).toMatchObject({ covers: 4 });
  });

  test("a second run builds on the first summary and covers more turns", async () => {
    const { summarizer, store, made } = fixture({ haiku: say(GOOD) });
    fill(store, 4, 10);
    const first = await summarizer.ensure(store, { force: true });
    expect(first!.covers).toBe(2);
    fill(store, 2, 10); // 6 turns now
    const second = await summarizer.ensure(store, { force: true });
    expect(second!.covers).toBe(4);
    expect(made.at(-1)!.inputs[0]).toContain("## Earlier summary");
  });

  test("a failing summary model falls back to the next in the chain", async () => {
    const { summarizer, store, made } = fixture({ haiku: fail, sol: say(GOOD) });
    fill(store, 5);
    const s = await summarizer.ensure(store, { force: true });
    expect(s!.model).toBe("sol");
    expect(made.map((b) => b.spec.key)).toEqual(["haiku", "sol"]);
  });

  test("a reply in the wrong shape counts as a failure", async () => {
    const { summarizer, store } = fixture({ haiku: say("Here is a nice summary."), sol: say(GOOD) });
    fill(store, 5);
    expect((await summarizer.ensure(store, { force: true }))!.model).toBe("sol");
  });

  test("every model failing leaves no summary", async () => {
    const { summarizer, store } = fixture({});
    fill(store, 5);
    expect(await summarizer.ensure(store, { force: true })).toBeUndefined();
    expect(store.readSummary()).toBeUndefined();
  });

  test("the provider filter applies: no OpenAI model for an Anthropic-only profile", async () => {
    const config = makeConfig({ providers: ["anthropic"], projects: { "client-b": { folder: "/tmp" } } });
    const { summarizer, store, made } = fixture({ haiku: fail, sol: say(GOOD) }, config);
    fill(store, 5);
    expect(await summarizer.ensure(store, { force: true })).toBeUndefined();
    expect(made.map((b) => b.spec.key)).toEqual(["haiku"]);
  });

  test("a project deny list applies to the summary chain", async () => {
    const config = makeConfig({ providers: ["openai", "anthropic"], projects: { "client-b": { folder: "/tmp", deny_models: ["haiku"] } } });
    const { summarizer, store, made } = fixture({ sol: say(GOOD) }, config);
    fill(store, 5);
    await summarizer.ensure(store, { force: true });
    expect(made.map((b) => b.spec.key)).toEqual(["sol"]);
  });
});

describe("secrets", () => {
  const key = "sk-" + "a1B2c3D4e5F6g7H8i9J0";
  test("a tool output that looks like a key is dropped; other text is masked", () => {
    const entries: Entry[] = [
      { ts: "t", type: "user", text: `use ${key} please` },
      { ts: "t", type: "tool_result", id: "1", output: "OPENAI_API_KEY=abcdefgh12345678" },
      { ts: "t", type: "tool_result", id: "2", output: "all fine" },
    ];
    const r = redactEntries(entries);
    expect(r.dropped).toBe(1);
    expect(JSON.stringify(r.entries)).not.toContain(key);
    expect(JSON.stringify(r.entries)).not.toContain("abcdefgh12345678");
    expect(r.entries[2]).toEqual(entries[2]!);
  });

  test("the summary model never sees the secret, and the summary says what was dropped", async () => {
    const { summarizer, store, made } = fixture({ haiku: say(GOOD.replace("Goal text", `leaked ${key}`)) });
    fill(store, 3);
    store.append({ type: "tool_result", id: "9", output: `token ghp_${"A1b2".repeat(6)}` });
    fill(store, 3);
    const s = await summarizer.ensure(store, { force: true });
    expect(made[0]!.inputs[0]).not.toContain("ghp_");
    expect(made[0]!.inputs[0]).toContain("[tool output dropped");
    expect(s!.text).not.toContain(key);
    expect(s!.text).toContain("1 tool output(s) were left out");
    expect(s!.dropped).toBe(1);
  });
});

describe("hand-over with a stored summary", () => {
  test("summary + last N turns, nothing older", async () => {
    const { summarizer, store } = fixture({ haiku: say(GOOD) });
    fill(store, 6);
    const stored = (await summarizer.ensure(store, { force: true }))!;
    const h = await buildHandover({ systemPrompt: "SYS", entries: store.read(), lastTurns: 2, stored });
    expect(h.summary).toBe(stored.text);
    expect(h.recent).toHaveLength(2);
    expect(h.context).toContain("## Summary\n## Goal");
    expect(h.context).toContain("User: ask 6");
    expect(h.context).toContain("User: ask 5");
    expect(h.context).not.toContain("ask 4");
  });

  test("turns after the summary but before the last N are not lost", async () => {
    const { summarizer, store } = fixture({ haiku: say(GOOD) });
    fill(store, 4);
    const stored = (await summarizer.ensure(store, { force: true }))!; // covers 2
    fill(store, 4); // 8 turns; last 2 verbatim, turns 3-6 not summarized
    const h = await buildHandover({ systemPrompt: "S", entries: store.read(), lastTurns: 2, stored });
    expect(h.recent).toHaveLength(6);
    expect(h.context).toContain("User: ask 3");
    expect(h.context).not.toContain("User: ask 2 ");
  });

  test("no summary and a small transcript: sent as is", async () => {
    const { store } = fixture({});
    fill(store, 9);
    const h = await buildHandover({ systemPrompt: "S", entries: store.read() });
    expect(h.summary).toBe("");
    expect(h.recent).toHaveLength(9);
    expect(h.context).toContain("User: ask 1 ");
    expect(turns(store.read())).toHaveLength(9);
  });
});
