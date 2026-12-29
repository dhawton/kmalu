// Turn usage from each CLI. The fake CLI sends frames copied from real runs (docs/daemon.md, "Model usage").
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { ClaudeBackend, claudeUsage } from "./claude";
import { CodexBackend, codexTurnUsage, type Breakdown } from "./codex";
import { OpencodeBackend, opencodeUsage } from "./opencode";
import type { Backend, ModelSpec, SessionOptions } from "./types";

const cwd = mkdtempSync(join(tmpdir(), "usage-"));
afterAll(() => rmSync(cwd, { force: true, recursive: true }));
for (const binary of ["codex", "claude", "opencode"]) symlinkSync(import.meta.dir + "/fixtures/cli.ts", join(cwd, binary));
const opts: SessionOptions = {
  role: "orchestrator", cwd, systemPrompt: "test", mcpServers: [{ name: "test", command: ["bun", "test.ts"] }],
  env: { PATH: cwd + ":" + dirname(process.execPath) },
};
const spec: ModelSpec = { backend: "codex", key: "test", model: "model", provider: "openai", auth: { kind: "login" } };
const usageOf = async (b: Backend) => {
  const events = await Array.fromAsync(b.send("usage"));
  const end = events.at(-1);
  if (end?.type !== "turn_end") throw Error(`expected turn_end, got ${JSON.stringify(events)}`);
  return end.usage;
};

test("Claude: the turn's tokens from `usage`, its cost from model_usage_since_last_result, not the running total", async () => {
  const b = new ClaudeBackend({ ...spec, backend: "claude", provider: "anthropic" });
  try {
    await b.start(opts);
    const want = { inputTokens: 2, outputTokens: 93, cacheReadTokens: 25450, cacheWriteTokens: 10678, reasoningTokens: 83,
      maxPromptTokens: 1 + 13418 + 5678, costUsd: 0.0024368 };
    expect(await usageOf(b)).toEqual(want);
    // total_cost_usd doubled; the turn's cost did not.
    expect(await usageOf(b)).toEqual(want);
  } finally { await b.stop(); }
});

test("Claude: no usage, no numbers; a cost only when every model has one", () => {
  expect(claudeUsage({ type: "result" })).toBeUndefined();
  expect(claudeUsage({ usage: { input_tokens: 1, output_tokens: 2 }, model_usage_since_last_result: { a: { costUSD: 1 }, b: {} } }))
    .toEqual({ inputTokens: 1, outputTokens: 2, cacheReadTokens: undefined, cacheWriteTokens: undefined, reasoningTokens: undefined,
      maxPromptTokens: undefined, costUsd: undefined });
});

test("Codex: the turn is the change of the thread total, with cached input and reasoning", async () => {
  const b = new CodexBackend(spec);
  try {
    await b.start(opts);
    const want = { inputTokens: 21523 - 19716, outputTokens: 45, cacheReadTokens: 19716, cacheWriteTokens: 0, reasoningTokens: 12, maxPromptTokens: 11000 };
    expect(await usageOf(b)).toEqual(want);
    // The second turn: the total has both turns, the record only this one.
    expect(await usageOf(b)).toEqual(want);
  } finally { await b.stop(); }
});

test("Codex: without a start total, or when the total went down, the turn's requests are added up", () => {
  const r = (input: number, cached: number, output: number): Breakdown =>
    ({ totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 });
  const requests = [r(100, 40, 5), r(200, 150, 7)];
  const fromRequests = { inputTokens: 110, outputTokens: 12, cacheReadTokens: 190, cacheWriteTokens: 0, reasoningTokens: 0, maxPromptTokens: 200 };
  expect(codexTurnUsage(undefined, r(5000, 4000, 100), requests)).toEqual(fromRequests);
  expect(codexTurnUsage(r(9000, 8000, 500), r(5000, 4000, 100), requests)).toEqual(fromRequests);
  expect(codexTurnUsage(r(1000, 500, 10), r(1300, 690, 22), requests)).toEqual(fromRequests);
  expect(codexTurnUsage(undefined, undefined, [])).toBeUndefined();
});

test("OpenRouter: tokens from the prompt result, the cost from the change of the session cost", async () => {
  const b = new OpencodeBackend({ ...spec, backend: "opencode", provider: "openrouter", model: "openrouter/test/model" });
  try {
    await b.start(opts);
    const tokens = { inputTokens: 586, outputTokens: 16, cacheReadTokens: 500, cacheWriteTokens: 0, reasoningTokens: 13 };
    expect(await usageOf(b)).toEqual({ ...tokens, costUsd: 0.002 });
    const second = await usageOf(b);
    expect(second).toMatchObject(tokens);
    expect(second!.costUsd).toBeCloseTo(0.003, 9);
  } finally { await b.stop(); }
});

test("OpenCode Go: a cost of 0 is not a cost", async () => {
  const b = new OpencodeBackend({ ...spec, backend: "opencode", provider: "opencode-go", model: "opencode-go/model" });
  try {
    await b.start({ ...opts, env: { ...opts.env, TEST_GO_COST: "1" } });
    expect((await usageOf(b))!.costUsd).toBeUndefined();
  } finally { await b.stop(); }
});

test("OpenCode: a loaded session has no known start cost", () => {
  expect(opencodeUsage({ inputTokens: 1, outputTokens: 2 }, undefined, 0.5)).toMatchObject({ outputTokens: 2, costUsd: undefined });
  expect(opencodeUsage(undefined, 0, 1)).toBeUndefined();
});
