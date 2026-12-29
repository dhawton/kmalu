import { expect, test } from "bun:test";
import type { WorkerRecord } from "../../src/daemon/protocol";
import { estimated, tokens } from "./usage";
import { closedDays, duration, sparkline, sumRuns, turnPositions, turnSeries } from "./workers";
import { receive, space, store, workerUrl } from "./store";

const base: WorkerRecord & { workspace: string } = {
  key: "w1@2026-06-02T10:00:00Z", agent: "w1", workspace: "one", role: "worker", title: "Test import", project: "app",
  branch: "feature/csv", models: ["base", "extra"], started: "2026-06-02T10:00:00Z", closed: "2026-06-02T11:24:00Z",
  outcome: "done", recorded: true, turns: 2, input: 80, output: 20, cacheRead: 55, cacheWrite: 10, costUsd: 1, unpricedTurns: 0,
};
const unknown = { ...base, agent: "w2", key: "other", input: 150, costUsd: 0, unpricedTurns: 2, models: ["local"] };
const blank = { search: "", project: "", role: "", model: "", outcome: "" };

test("sort within local days, with unknown costs last and filters on the entire model list", () => {
  const older = { ...base, key: "old", closed: "2026-05-30T13:00:00Z", title: "", recorded: false, outcome: undefined };
  const rows = [older, unknown, base];
  for (const ascending of [false, true]) {
    expect(closedDays(rows, blank, "costUsd", ascending).map(([, runs]) => runs.map(w => w.key)))
      .toEqual([[base.key, unknown.key], ["old"]]);
  }
  expect(closedDays(rows, blank, "tokens", false)[0]?.[1][0]).toBe(unknown);
  for (const search of ["W1", "CSV", "import"]) {
    expect(closedDays(rows, { project: "app", role: "worker", outcome: "done", model: "extra", search }, "closed", false)[0]?.[1]).toEqual([base]);
  }
  expect(closedDays(rows, { ...blank, outcome: "unknown" }, "title", false)[0]?.[1]).toEqual([older]);
  expect(duration(base, 0)).toBe("1h 24m");
  expect(tokens(sumRuns(rows))).toBe(370);
  expect(estimated(sumRuns([unknown]))).toBe("unknown");
  expect(estimated(sumRuns(rows))).toBe("$2.00");
});

test("turns follow elapsed time, track model switches and accumulate only known costs", () => {
  const turns = [0, 1, 4].map((n, i) => ({
    t: new Date(n * 60_000).toISOString(), model: i ? "extra" : "base", input: 40, output: 10, cacheRead: 500, cacheWrite: 0,
    costUsd: i === 1 ? 0.1 : undefined,
  }));
  const points = turnSeries(turns, true);
  expect(points.map(tokens)).toEqual([50, 100, 150]);
  expect(points.map(estimated)).toEqual(["unknown", "$0.10", "$0.10"]);
  expect(points.map(p => p.changed)).toEqual([false, true, false]);
  expect(turnSeries(turns, false).map(tokens)).toEqual([50, 50, 50]);
  expect(turnPositions(turns.map(t => t.t)).map(p => p.x)).toEqual([0, 25, 100]);
  expect(turnPositions([turns[0]!.t])[0]?.x).toBe(50);
  expect(sparkline(turns)).not.toContain("NaN");
});

test("history stays with its run and workspace, prepends older pages and refreshes the tail without duplicates", () => {
  const workspace = "test-run";
  const key = base.key;
  const s = space(workspace);
  s.run = { key };
  expect(workerUrl(key)).toBe("#/worker/w1%402026-06-02T10%3A00%3A00Z");
  expect(workerUrl(key, "a b")).toStartWith("#/w/a%20b/worker/");
  const page = (times: string[], before?: string) => ({
    type: "worker_history" as const, workspace, key, before, more: !before,
    entries: times.map(ts => ({ type: "assistant" as const, text: ts, ts })),
  });
  receive(page(["2", "3"]));
  receive({ ...page(["other"]), key: "w1@later" });
  receive(page(["1"], "2"));
  receive(page(["1"], "2"));
  receive(page(["3", "4"]));
  expect(s.run.chat?.map(e => e.ts)).toEqual(["1", "2", "3", "4"]);
  expect(s.run.more).toBe(false);
  receive(page(["7", "8"]));
  expect(s.run.chat?.map(e => e.ts)).toEqual(["7", "8"]);
  expect(s.run.more).toBe(true);
  delete store.spaces[workspace];
});
