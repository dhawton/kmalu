import { expect, test } from "bun:test";
import type { UsageAgent, UsageReport, UsageRow } from "../../src/daemon/protocol";
import { change, costSource, estimated, money, sorted, summarize, tokens, wider } from "./usage";

const days = Array.from({ length: 30 }, (_, i) => "2026-06-" + String(i + 1).padStart(2, "0"));
const row: UsageRow = {
  day: days[29]!, model: "base", provider: "openai", backend: "codex", role: "worker", work: "build", project: "app", auth: "login",
  turns: 2, input: 100, output: 20, cacheRead: 50, cacheWrite: 10, reasoning: 5, costUsd: 0.1, unpricedTurns: 0, cliCostTurns: 0, ms: 500,
};
const agent: UsageAgent = {
  agent: "w1", role: "worker", work: "build", project: row.project, models: ["base"], first: row.day, last: row.day,
  input: 100, output: 20, cacheRead: 50, cacheWrite: 10, costUsd: 0.1, turns: 2, unpricedTurns: 0,
  byModel: { base: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, costUsd: 0.1, turns: 2, unpricedTurns: 0 } },
};
function report(n: number, rows: UsageRow[], agents: UsageAgent[] = []): UsageReport {
  return { days: days.slice(-n), rows, agents, workersPerDay: { [row.day]: 1 }, generated: row.day };
}

test("daily stacks keep quiet days and separate workspaces, exclude caches and count reasoning once", () => {
  const data = report(7, [row, { ...row, project: "", role: "reviewer" }], [
    agent, { ...agent, project: "other" }, { ...agent, role: "reviewer", agent: "r1" },
  ]);
  const sources = ["one", "two"].map(workspace => ({ workspace, report: data }));
  const summary = summarize(sources, "model");
  expect(summary.total).toMatchObject({ turns: 8, workers: 2, input: 400, output: 80, cacheRead: 200, cacheWrite: 40 });
  expect(summary.agents).toHaveLength(4);
  expect(summary.models).toHaveLength(1);
  expect(summary.projects).toHaveLength(4);
  expect(summary.days).toHaveLength(7);
  expect(summary.days[0]).toMatchObject({ workers: 0, turns: 0 });
  expect(summary.days.at(-1)?.workers).toBe(2);
  expect(tokens(summary.days.at(-1)!.parts.get("base")!)).toBe(480);
  expect(summarize(sources, "project").series.map(s => s.name).sort()).toEqual(["Other", "Other", "app", "app"]);
  expect(summarize(sources, "role").series.map(s => s.name).sort()).toEqual(["reviewer", "worker"]);
});

test("only the preceding range contributes to change, and unique workers require exact coverage", () => {
  expect([wider(7), wider(14), wider(30), wider(90)]).toEqual([14, 30, 90, undefined]);
  const history = report(30, [row, { ...row, day: days[0]! }, { ...row, day: days[2]!, turns: 5 }]);
  const source = { workspace: "", report: report(14, [row]), history };
  expect(summarize([source], "role").previous).toMatchObject({ turns: 5, workers: undefined });
  const week = report(7, [row], [agent]);
  const two = report(14, [row, { ...row, day: days[16]! }], [{ ...agent, turns: 4 }, { ...agent, agent: "w2" }]);
  expect(summarize([{ workspace: "", report: week, history: two }], "model").previous?.workers).toBe(2);
  expect(summarize([{ workspace: "", report: week }], "model").previous).toBeUndefined();
  expect(change(4, 5)).toBe("-20%");
  expect(change(4, 0)).toBe("New");
  expect(change(4)).toBe("");
});

test("unknown estimates sort last both ways, priced turns still count and login notes follow auth", () => {
  const unknown = { ...row, model: "local", auth: "api_key" as const, costUsd: 0, unpricedTurns: 2 };
  const data = report(7, [unknown, row, { ...row, model: "large", costUsd: 1 }], [agent]);
  const summary = summarize([{ workspace: "", report: data }], "model");
  expect(summary.total.unpricedTurns).toBe(2);
  expect(estimated(summary.total)).toBe("$1.10");
  expect(money(0.001)).toBe("<$0.01");
  expect(summary.agents[0]?.login).toBe(true);
  expect(summary.models[0]?.login).toBe(false);
  expect(sorted(summary.models, "costUsd", true).map(estimated)).toEqual(["$0.10", "$1.00", "unknown"]);
  expect(sorted(summary.models, "costUsd", false).map(estimated)).toEqual(["$1.00", "$0.10", "unknown"]);
  expect(sorted(summary.models, "name", true).map(m => m.name)).toEqual(["base", "large", "local"]);
  expect(estimated(summarize([{ workspace: "", report: report(7, [unknown]) }], "role").total)).toBe("unknown");
});

test("cost sources count priced turns only and workers keep their own cache counts", () => {
  const data = report(7, [
    { ...row, model: "cli", cliCostTurns: 2 },
    { ...row, turns: 3, unpricedTurns: 1 },
    { ...row, model: "local", costUsd: 0, unpricedTurns: 2 },
  ], [agent]);
  const summary = summarize([{ workspace: "", report: data }], "model");
  expect(summary.total).toMatchObject({ reasoning: 15, output: 60, cliCostTurns: 2 });
  expect(summary.models.map(costSource)).toEqual(["CLI reported", "From rates", ""]);
  expect(costSource(summary.projects[0]!)).toBe("2 CLI · 2 from rates");
  expect(summary.agents[0]).toMatchObject({ cacheRead: 50, cacheWrite: 10 });
  expect(costSource(summary.agents[0]!)).toBe("");
});
