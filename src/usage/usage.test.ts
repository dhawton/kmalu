import { afterAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildReport, lastHours, UsageLog, usageRange, type UsageLine } from "./log";
import { BUILTIN_PRICES, PRICES_AS_OF, priceCost, turnCost } from "./prices";
import { lastDays } from "../metrics/metrics";

const dir = mkdtempSync(join(tmpdir(), "usage-log-"));
afterAll(() => rmSync(dir, { force: true, recursive: true }));

// Noon, local time: days do not shift with the time zone.
const NOW = new Date(2026, 11, 29, 12).getTime();
const at = (daysAgo: number, hour = 10) => new Date(2026, 11, 29 - daysAgo, hour).toISOString();
const line = (extra: Partial<UsageLine> = {}): UsageLine => ({
  t: at(0), agent: "w1", role: "worker", project: "alpha", backend: "claude", provider: "anthropic", key: "sonnet",
  model: "claude-sonnet-5-5", auth: "login", input: 100, output: 50, cacheRead: 1000, cacheWrite: 10, reasoning: 5,
  costUsd: 0.01, costSource: "cli", ms: 2000, stop: "done", ...extra,
});

test("cost order: the CLI's number, then the kmalu.toml price, then the built-in table, else unknown", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, maxPromptTokens: 50_000 };
  expect(turnCost({ ...usage, costUsd: 1.5 }, "claude-sonnet-5-5", { input: 1, output: 1 })).toEqual({ costUsd: 1.5, source: "cli" });
  expect(turnCost(usage, "claude-sonnet-5-5", { input: 1, output: 2 })).toEqual({ costUsd: 3, source: "config" });
  expect(turnCost(usage, "claude-sonnet-5-5")).toEqual({ costUsd: 12, source: "builtin" });
  expect(turnCost(usage, "openrouter/some/model")).toEqual({ source: "unknown" });
  expect(turnCost(undefined, "claude-sonnet-5-5")).toEqual({ source: "unknown" });
  // A CLI cost of 0 with tokens (OpenCode Go) is not a price.
  expect(turnCost({ ...usage, costUsd: 0 }, "opencode-go/glm-5.3-flash")).toEqual({ source: "unknown" });
  expect(turnCost({ costUsd: 0 }, "x")).toEqual({ costUsd: 0, source: "cli" });
});

test("a price that does not cover the turn gives unknown, never 0", () => {
  const astra = BUILTIN_PRICES["gpt-6.3-astra"]!;
  // Cached input and output at the short-context price.
  expect(priceCost({ inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6, maxPromptTokens: 1000 }, astra)).toBeCloseTo(48.4, 9);
  // Over the short-context limit, or the request size not known.
  expect(priceCost({ inputTokens: 1, maxPromptTokens: 300_000 }, astra)).toBeUndefined();
  expect(priceCost({ inputTokens: 1 }, astra)).toBeUndefined();
  // Cache writes with no cache write price.
  expect(priceCost({ inputTokens: 1, cacheWriteTokens: 5, maxPromptTokens: 10 }, astra)).toBeUndefined();
  expect(priceCost({ inputTokens: 1, cacheReadTokens: 5 }, { input: 1, output: 1 })).toBeUndefined();
  expect(priceCost({ inputTokens: 2e6 }, { input: 1, output: 1 })).toBe(2);
});

test("the report adds up turns per day, model, role, project and auth; unknown costs stay out of the sum", () => {
  const r = buildReport([
    line({ t: at(1) }),
    line({ t: at(1, 15), costUsd: 0.02 }),
    line({ t: at(1), agent: "w2", costUsd: undefined, costSource: "unknown" }),
    line({ t: at(0), agent: "orch", role: "orchestrator", project: "", model: "gpt-6.2-sol", backend: "codex", provider: "openai",
      auth: "api_key", costSource: "builtin", input: undefined, output: undefined, cacheRead: undefined, cacheWrite: undefined, reasoning: undefined }),
    line({ t: at(9) }),
  ], 7, NOW);
  expect(r.unit).toBe("day");
  expect(r.days).toEqual(lastDays(NOW, 7));
  expect(r.rows).toHaveLength(2);
  expect(r.rows[0]).toEqual({ day: r.days[5]!, model: "claude-sonnet-5-5", provider: "anthropic", backend: "claude", role: "worker",
    work: "", project: "alpha", auth: "login", turns: 3, input: 300, output: 150, cacheRead: 3000, cacheWrite: 30, reasoning: 15,
    costUsd: 0.03, unpricedTurns: 1, cliCostTurns: 2, ms: 6000 });
  expect(r.rows[1]).toMatchObject({ role: "orchestrator", auth: "api_key", turns: 1, input: 0, costUsd: 0.01, cliCostTurns: 0 });
  expect(r.workersPerDay[r.days[5]!]).toBe(2);
  expect(r.workersPerDay[r.days[6]!]).toBe(0);
  expect(Object.keys(r.workersPerDay)).toEqual(r.days);
  expect(r.agents.map((a) => a.agent)).toEqual(["orch", "w1", "w2"]);
  expect(r.agents[1]).toMatchObject({ turns: 2, costUsd: 0.03, first: at(1), last: at(1, 15), models: ["claude-sonnet-5-5"] });
  expect(r.agents[2]).toMatchObject({ unpricedTurns: 1, costUsd: 0 });
  expect(r.pricesAsOf).toBe(PRICES_AS_OF);
  expect(buildReport([line()], 7, NOW).pricesAsOf).toBeUndefined();
});

test("the report splits a model by what it was used for, and an agent by model", () => {
  const r = buildReport([
    line({ t: at(1), work: "build" }),
    line({ t: at(1, 5), work: "build", model: "gpt-6.3-astra", costUsd: 0.5 }),
    line({ t: at(1, 9), work: "summary", model: "claude-haiku-5-5", costUsd: undefined, costSource: "unknown" }),
    line({ t: at(1, 2), agent: "w2", work: "ui", model: "gpt-6.3-astra" }),
    line({ t: at(1, 3), agent: "r1", role: "reviewer", work: "review", model: "gpt-6.3-astra" }),
  ], 7, NOW);
  const astra = r.rows.filter((x) => x.model === "gpt-6.3-astra").map((x) => [x.work, x.role, x.turns]);
  expect(astra.sort()).toEqual([["build", "worker", 1], ["review", "reviewer", 1], ["ui", "worker", 1]]);
  const w1 = r.agents.find((a) => a.agent === "w1")!;
  // A summary counts for the agent. It does not name the work of the agent.
  expect(w1).toMatchObject({ work: "build", turns: 3 });
  expect([...w1.models].sort()).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "gpt-6.3-astra"]);
  expect(w1.byModel["gpt-6.3-astra"]).toEqual({ turns: 1, input: 100, output: 50, cacheRead: 1000, cacheWrite: 10, costUsd: 0.5, unpricedTurns: 0 });
  expect(w1.byModel["claude-haiku-5-5"]).toMatchObject({ turns: 1, costUsd: 0, unpricedTurns: 1 });
  expect(r.agents.find((a) => a.agent === "w2")!.work).toBe("ui");
  // A line from an older kmalu has no work.
  expect(buildReport([line()], 7, NOW).agents[0]!.work).toBe("");
});

test("agent days combine models, omit quiet days and keep projects and unpriced turns separate", () => {
  const r = buildReport([
    line({ t: at(2, 23) }),
    line({ t: at(2, 0), model: "other", costUsd: undefined, costSource: "unknown" }),
    line({ t: at(0, 0) }),
    line({ t: at(0, 1), project: "beta" }),
    line({ t: at(7) }),
  ], 7, NOW);
  expect(r.agents.find(a => a.project === "alpha")!.byDay).toEqual({
    [r.days[4]!]: { turns: 2, input: 200, output: 100, cacheRead: 2000, cacheWrite: 20, costUsd: 0.01, unpricedTurns: 1 },
    [r.days[6]!]: { turns: 1, input: 100, output: 50, cacheRead: 1000, cacheWrite: 10, costUsd: 0.01, unpricedTurns: 0 },
  });
});

test("the log appends private lines, reads only new bytes and waits for a half-written line", () => {
  const file = join(dir, "usage.jsonl");
  const log = new UsageLog(file, () => NOW);
  expect(log.report(7).rows).toEqual([]);
  log.append(line());
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8").startsWith('{"t":"')).toBe(true);
  expect(log.report(7).rows[0]!.turns).toBe(1);
  const half = JSON.stringify(line());
  appendFileSync(file, half.slice(0, 20));
  expect(log.report(7).rows[0]!.turns).toBe(1);
  appendFileSync(file, half.slice(20) + "\nnot json\n");
  expect(log.report(7).rows[0]!.turns).toBe(2);
  log.append({ ...line(), t: at(95) });
  expect(log.report(90).rows[0]!.turns).toBe(2);
});

test("at start, old lines go once the file has lines older than 100 days", () => {
  const file = join(dir, "prune.jsonl");
  const text = (days: number[]) => days.map((d) => JSON.stringify(line({ t: at(d) })) + "\n").join("");
  writeFileSync(file, text([95, 10]));
  const log = new UsageLog(file, () => NOW);
  log.prune();
  expect(readFileSync(file, "utf8")).toBe(text([95, 10]));
  writeFileSync(file, text([120, 95, 89, 0]));
  log.prune();
  expect(readFileSync(file, "utf8")).toBe(text([89, 0]));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(log.report(90).rows.reduce((a, r) => a + r.turns, 0)).toBe(2);
  new UsageLog(join(dir, "none.jsonl")).prune();
  expect(existsSync(join(dir, "none.jsonl"))).toBe(false);
});

test("a big file: the second report reads only what was added", () => {
  const file = join(dir, "big.jsonl");
  const one = JSON.stringify(line({ t: at(3) })) + "\n";
  writeFileSync(file, one.repeat(100_000));
  const log = new UsageLog(file, () => NOW);
  const first = performance.now();
  expect(log.report(30).rows[0]!.turns).toBe(100_000);
  const firstMs = performance.now() - first;
  log.append(line());
  const second = performance.now();
  expect(log.report(30).rows.reduce((a, r) => a + r.turns, 0)).toBe(100_001);
  expect(performance.now() - second).toBeLessThan(Math.max(firstMs, 50));
});

test("the last 24 hours: one bucket per local hour, quiet hours too, and nothing older", () => {
  const now = new Date(2026, 11, 29, 12, 34).getTime();
  const r = buildReport([
    line({ t: new Date(2026, 11, 28, 12, 59).toISOString() }),
    line({ t: new Date(2026, 11, 28, 13, 0).toISOString() }),
    line({ t: new Date(2026, 11, 29, 12, 5).toISOString() }),
    line({ t: new Date(2026, 11, 29, 12, 30).toISOString(), agent: "w2", project: "beta" }),
  ], { hours: 24 }, now);
  expect(r.unit).toBe("hour");
  expect(r.days).toHaveLength(24);
  expect([r.days[0], r.days[11], r.days.at(-1)]).toEqual(["2026-12-28T13", "2026-12-29T00", "2026-12-29T12"]);
  expect(r.rows.map((x) => [x.day, x.project, x.turns])).toEqual([["2026-12-28T13", "alpha", 1], ["2026-12-29T12", "alpha", 1], ["2026-12-29T12", "beta", 1]]);
  expect(Object.keys(r.workersPerDay)).toEqual(r.days);
  expect(r.workersPerDay["2026-12-29T12"]).toBe(2);
  expect(r.workersPerDay["2026-12-29T03"]).toBe(0);
  expect(Object.keys(r.agents.find((a) => a.agent === "w1")!.byDay)).toEqual(["2026-12-28T13", "2026-12-29T12"]);
});

test("a change of clock: a missing hour is not there, two equal hours are one bucket, and no turn is lost or added", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = "Europe/Berlin";
    // 29 March 2026: 02:00 does not exist.
    const spring = lastHours(Date.parse("2026-03-29T10:20:00Z"), 24).hours;
    expect(spring).toHaveLength(24);
    expect(spring).not.toContain("2026-03-29T02");
    expect([spring[0], spring.at(-1)]).toEqual(["2026-03-28T12", "2026-03-29T12"]);
    // 25 October 2026: 02:00 comes twice (00:00Z and 01:00Z).
    const now = Date.parse("2026-10-25T10:20:00Z");
    const autumn = buildReport(["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"].map((t) => line({ t })), { hours: 24 }, now);
    expect(autumn.days).toHaveLength(23);
    expect(autumn.rows.map((r) => [r.day, r.turns])).toEqual([["2026-10-25T02", 2]]);
    // 24 hours after the first 02:00 the range starts at the second one: the first is out, also with the same name.
    const later = buildReport(["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"].map((t) => line({ t })), { hours: 24 }, Date.parse("2026-10-26T00:20:00Z"));
    expect(later.days).toHaveLength(24);
    expect(later.rows.map((r) => [r.day, r.turns])).toEqual([["2026-10-25T02", 1]]);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("a usage request takes days or hours: 24, not both", () => {
  expect(usageRange({})).toEqual({ range: 30 });
  expect(usageRange({ days: 7 })).toEqual({ range: 7 });
  expect(usageRange({ hours: 24 })).toEqual({ range: { hours: 24 } });
  for (const bad of [{ hours: 12 }, { hours: "24" }, { days: 8 }, { days: 7, hours: 24 }]) expect(usageRange(bad)).toHaveProperty("error");
});
