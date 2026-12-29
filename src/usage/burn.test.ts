import { expect, test } from "bun:test";
import type { LimitsReport, LimitWindow } from "../daemon/protocol";
import { listRuns } from "../workers/report";
import { burnReport } from "./burn";
import type { UsageLine } from "./log";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const turn = (minutes: number, extra: Partial<UsageLine> = {}): UsageLine => ({
  t: ago(minutes), agent: "w1", role: "worker", work: "build", project: "alpha", backend: "claude", provider: "anthropic", key: "sonnet", model: "m1", auth: "login",
  input: 10, output: 5, cacheRead: 100, cacheWrite: 1, costUsd: 0.5, costSource: "cli", ms: 60_000, stop: "done", ...extra,
});
const window = (percentPerHour?: number): LimitWindow => ({ name: "5h", usedPercent: 50, readAt: ago(0), risk: "ok", history: [], ...(percentPerHour === undefined ? {} : { percentPerHour }) });
const limits = (w: LimitWindow[]): LimitsReport => ({ subscriptions: [{ backend: "claude", provider: "anthropic", label: "Claude", windows: w }], generated: ago(0) });
const report = (lines: UsageLine[], w: LimitWindow[] = []) => {
  const runs = [{ key: `w1@${ago(300)}`, agent: "w1", role: "worker" as const, project: "alpha", title: "t", started: ago(300) }];
  return burnReport(lines, listRuns(runs, lines, NOW), limits(w), NOW);
};

test("adds up the last 60 minutes per project and per worker run; the orchestrator is only in a project row", () => {
  const r = report([turn(200), turn(60), turn(59), turn(10, { model: "m2" }), turn(5, { model: "m2", costUsd: undefined, input: undefined }),
    turn(3, { agent: "orch", role: "orchestrator", project: "", costUsd: undefined, output: 9000 })]);
  expect(r.windowMinutes).toBe(60);
  expect(r.rows).toEqual([
    { kind: "project", key: "", label: "", project: "", turns: 1, tokensPerHour: 9111, unpricedTurns: 1, models: ["m1"], last: ago(3) },
    { kind: "project", key: "alpha", label: "alpha", project: "alpha", turns: 3, tokensPerHour: 338, costPerHour: 1, unpricedTurns: 1, models: ["m2", "m1"], last: ago(5) },
    { kind: "worker", key: `w1@${ago(300)}`, label: "w1", project: "alpha", turns: 3, tokensPerHour: 338, costPerHour: 1, unpricedTurns: 1, models: ["m2", "m1"], last: ago(5) },
  ]);
});

test("shares the rate of a limit by cost, by tokens when a price is missing, and never with API keys", () => {
  const parts = (lines: UsageLine[], w = [window(12)]) => Object.fromEntries(report(lines, w).rows.filter((r) => r.kind === "project").map((r) => [r.project, r.limits?.[0]?.percentPerHour]));
  expect(parts([turn(5, { costUsd: 3 }), turn(5, { project: "beta", costUsd: 1 }), turn(5, { project: "gamma", auth: "api_key", costUsd: 9 })])).toEqual({ alpha: 9, beta: 3, gamma: undefined });
  expect(parts([turn(5, { costUsd: undefined }), turn(5, { project: "beta", costUsd: 1 })])).toEqual({ alpha: 6, beta: 6 });
  expect(parts([turn(5)], [window(0), window()])).toEqual({ alpha: undefined });
});

test("a quiet hour has no rows", () => expect(report([turn(61)]).rows).toEqual([]));
