import { expect, test } from "bun:test";
import type { DemandRow, Metrics } from "../../src/daemon/protocol";
import { change, chart, sortedDemand, waitTime } from "./demand";
import { receive, space } from "./store";

function row(project: string, start: number, score: number): DemandRow {
  return { project, score, parts: { incoming: score, prs: 0, queued: 0, questions: 0, assigned: 0 },
    history: [...Array(13).fill(start), score] };
}

test("chart places daily values evenly, with zero at the baseline and the peak at the top", () => {
  const plot = chart([0, 4, 2], 120, false);
  expect(plot.points).toEqual([
    { x: 4, y: 29, value: 0, daysAgo: 2 },
    { x: 60, y: 4, value: 4, daysAgo: 1 },
    { x: 116, y: 16.5, value: 2, daysAgo: 0 },
  ]);
  const large = chart([0, 3, 5], 650, true);
  expect(large.ticks.map(t => t.value)).toEqual([0, 3, 6]);
  expect(large.points[1]?.y).toBe(large.ticks[1]?.y);
  expect(large.points[2]?.x).toBe(large.right);
});

test("zero histories stay flat and a single observation is today", () => {
  for (const large of [true, false]) {
    const zero = chart(Array(14).fill(0), 320, large);
    expect(zero.points.every(p => p.y === zero.base)).toBe(true);
    expect(zero.points[0]?.daysAgo).toBe(13);
    const single = chart([4], 320, large);
    expect(single.points).toEqual([{ x: single.right, y: large ? 10 : 4, value: 4, daysAgo: 0 }]);
    expect(chart([], 320, large).points).toBeEmpty();
  }
});

test("sort by current demand or 14-day change, keeping daemon order for ties", () => {
  const rows = [row("demo", 10, 7), row("", 0, 2), row("work", 4, 7)];
  expect(change(rows[0]!)).toBe(-3);
  expect(sortedDemand(rows, "score").map(r => r.project)).toEqual(["demo", "work", ""]);
  expect(sortedDemand(rows, "growth").map(r => r.project)).toEqual(["work", "", "demo"]);
  expect(rows.map(r => r.project)).toEqual(["demo", "", "work"]);
});

test("question wait uses human units and keeps zero", () => {
  expect([0, 350, 1900, 420000, 5400000].map(waitTime)).toEqual(["0 s", "<1 s", "1 s", "7 min", "1.5 h"]);
});

test("status and live pushes replace metrics, reconnecting without metrics clears the old rows", () => {
  const status = { type: "status" as const, agents: [], questions: [] };
  const metrics: Metrics = { demand: [row("demo", 1, 2)], projects: [], updated: "2026-03-20T12:00:00Z" };
  receive({ ...status, metrics });
  expect(space().metrics).toEqual(metrics);
  receive({ type: "metrics", metrics: { ...metrics, demand: [row("demo", 1, 3)] } });
  expect(space().metrics?.demand[0]?.score).toBe(3);
  receive(status);
  expect(space().metrics).toBeUndefined();
});
