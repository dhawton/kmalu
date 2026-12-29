import { expect, test } from "bun:test";
import type { UsageAgent, UsageReport, UsageRow } from "../../src/daemon/protocol";
import { change, costSource, estimated, money, pastHours, sectionTrends, sorted, summarize, tokens, wider } from "./usage";

const days = Array.from({ length: 30 }, (_, i) => "2026-06-" + String(i + 1).padStart(2, "0"));
const row: UsageRow = {
  day: days[29]!, model: "base", provider: "openai", backend: "codex", role: "worker", work: "build", project: "app", auth: "login",
  turns: 2, input: 100, output: 20, cacheRead: 50, cacheWrite: 10, reasoning: 5, costUsd: 0.1, unpricedTurns: 0, cliCostTurns: 0, ms: 500,
};
const agent: UsageAgent = {
  agent: "w1", role: "worker", work: "build", project: row.project, models: ["base"], first: row.day, last: row.day,
  input: 100, output: 20, cacheRead: 50, cacheWrite: 10, costUsd: 0.1, turns: 2, unpricedTurns: 0,
  byModel: { base: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, costUsd: 0.1, turns: 2, unpricedTurns: 0 } },
  byDay: { [row.day]: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, costUsd: 0.1, turns: 2, unpricedTurns: 0 } },
};
function report(n: number, rows: UsageRow[], agents: UsageAgent[] = []): UsageReport {
  return { unit: "day", days: days.slice(-n), rows, agents, workersPerDay: { [row.day]: 1 }, generated: row.day };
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

test("filtering trends by model keeps daily use, unpriced turns and quiet days without changing totals or workers", () => {
  const sources = [{ workspace: "one", report: report(7, [
    row, { ...row, model: "elsewhere", work: "ui", input: 700 },
    { ...row, work: "summary", input: 10, output: 5, costUsd: 0, unpricedTurns: 2 },
    { ...row, work: "", day: days[28]! },
  ], [agent]) }];
  const summary = summarize(sources, "use", "base");
  expect(summary.total).toEqual(summarize(sources, "model").total);
  expect(summary.models).toHaveLength(2);
  expect(summary.series.map(s => s.name)).toEqual(["Build", "Not recorded", "Summaries"]);
  expect(summary.days[0]).toMatchObject({ turns: 0, input: 0, output: 0 });
  const last = summary.days.at(-1)!;
  expect(last).toMatchObject({ input: 110, output: 25, costUsd: 0.1, turns: 4, unpricedTurns: 2, workers: 1 });
  expect(tokens(last)).toBe(135);
  expect(estimated(last.parts.get("summary")!)).toBe("unknown");
  expect(summary.days.at(-2)!.parts.get("")?.name).toBe("Not recorded");
  expect(summary.models[0]!.details.uses.map(tokens)).toEqual([120, 120, 15]);
  expect(summarize(sources, "use").series[0]?.name).toBe("UI");
});

test("model details rank all roles on that model alone and keep same-named projects and agents separate", () => {
  const mixed = { ...agent, models: ["other", "base"], input: 10100,
    byModel: { ...agent.byModel, other: { ...agent.byModel.base!, input: 10000 } } };
  const review = { ...agent, agent: "r1", role: "reviewer" as const, work: "review", output: 300,
    byModel: { base: { ...agent.byModel.base!, output: 300 } } };
  const data = report(7, [row, { ...row, role: "reviewer", work: "review", output: 300 },
    { ...row, model: "other", input: 10000 }], [mixed, review]);
  const summary = summarize(["one", "two"].map(workspace => ({ workspace, report: data })), "project", "other");
  const model = summary.models[0]!;
  expect(tokens(model)).toBe(1040);
  expect(model.details.uses.map(r => [r.name, tokens(r)])).toEqual([["Review", 800], ["Build", 240]]);
  expect(model.details.projects.map(r => [r.workspace, r.name, tokens(r)])).toEqual([["one", "app", 520], ["two", "app", 520]]);
  expect(model.details.agents.map(r => [r.name, r.use, r.workspace, tokens(r)])).toEqual([
    ["r1", "Review", "one", 400], ["r1", "Review", "two", 400], ["w1", "Build", "one", 120], ["w1", "Build", "two", 120],
  ]);
  expect(summary.agents.map(r => [r.name, r.use, tokens(r)])).toEqual([["w1", "Build", 10120], ["w1", "Build", 10120]]);
});

test("section charts follow table order and keep full totals and legend colors when trends are filtered", () => {
  const sources = [{ workspace: "one", report: report(7, [
    row, { ...row, model: "big", project: "tools", input: 800, costUsd: 0, unpricedTurns: 2 },
    { ...row, project: "tools", day: days[28]! },
  ]) }];
  const summary = summarize(sources, "model", "base");
  const dates = summary.days.map(d => d.day);
  const model = sectionTrends(sorted(summary.models, "name", true), dates)!;
  expect(model.series.map(s => s.name)).toEqual(["base", "big"]);
  expect(model.series[0]!.color).toBe(summary.series[0]!.color);
  expect(model.series.map(tokens)).toEqual([240, 820]);
  expect(model.days[0]!.turns).toBe(0);
  expect(model.days.at(-1)).toMatchObject({ input: 900, output: 40, costUsd: 0.1, unpricedTurns: 2 });
  expect(estimated(model.days.at(-1)!.parts.get(model.series[1]!.key)!)).toBe("unknown");
  const projects = sectionTrends(summary.projects, dates)!;
  expect(projects.series.map(tokens)).toEqual([120, 940]);
  expect(projects.series[1]!.color).toBe(summarize(sources, "project").series[0]!.color);
  expect(projects.days.map(tokens)).toEqual(model.days.map(tokens));
});

test("worker charts keep each workspace and project distinct, folding only the remaining workers into Other", () => {
  const workers = Array.from({ length: 6 }, (_, i) => ({ ...agent, project: "p" + i }));
  const data = report(7, [row], [...workers, { ...agent, agent: "r", role: "reviewer" }]);
  const summary = summarize(["one", "two"].map(workspace => ({ workspace, report: data })), "role");
  const dates = summary.days.map(d => d.day);
  const chart = sectionTrends(summary.agents, dates, 10)!;
  expect(chart.series).toHaveLength(11);
  expect(chart.series.at(-1)).toMatchObject({ name: "Other", turns: 4, input: 200, output: 40, costUsd: 0.2 });
  expect(chart.days.at(-1)!.parts.size).toBe(11);
  expect(chart.days.at(-1)!.parts.get("other")!.turns).toBe(4);
  expect(chart.days.at(-1)!.turns).toBe(24);
  expect(sectionTrends([{ ...summary.agents[0]!, byDay: undefined }], dates)).toBeUndefined();
});

test("hourly comparisons use only complete consecutive hours seen in this tab", () => {
  function hours(from: number): UsageReport {
    const keys = Array.from({ length: 24 }, (_, i) => new Date(Date.UTC(2026, 5, 1, i + from)).toISOString().slice(0, 13));
    return {
      ...report(7, []), unit: "hour", days: keys, rows: keys.map(day => ({ ...row, day })),
      agents: [{ ...agent, byDay: Object.fromEntries(keys.map(day => [day, agent.byModel.base!])) }],
    };
  }
  const first = hours(0), middle = hours(12), current = hours(24);
  const partial = pastHours([], first, middle);
  expect(partial.length).toBe(12);
  expect(pastHours([], first, current)).toEqual([]);
  const past = pastHours(partial, middle, current);
  expect(summarize([{ workspace: "", report: current, past }], "model").previous)
    .toMatchObject({ turns: 48, workers: 1, input: 2400 });
  expect(summarize([{ workspace: "", report: current, past: partial }], "model").previous).toBeUndefined();
});
