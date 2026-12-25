import type { DemandRow } from "../../src/daemon/protocol";

export type DemandSort = "score" | "growth";

export function change(row: DemandRow) {
  return row.score - (row.history[0] ?? row.score);
}

export function sortedDemand<T extends DemandRow>(rows: T[], sort: DemandSort) {
  return [...rows].sort((a, b) => sort === "score" ? b.score - a.score : change(b) - change(a));
}

export function trend(delta: number) {
  return delta > 0 ? "amber" : delta < 0 ? "mint" : "dim";
}

export function waitTime(ms: number) {
  if (ms < 1000) return ms ? "<1 s" : "0 s";
  if (ms < 60000) return Math.floor(ms / 1000) + " s";
  if (ms < 3600000) return Math.floor(ms / 60000) + " min";
  return Math.round(ms / 360000) / 10 + " h";
}

export function chart(values: number[], width: number, large: boolean) {
  const height = large ? 140 : 32;
  const base = large ? height - 23 : height - 3;
  const top = large ? 10 : 4;
  const peak = Math.max(1, ...values);
  // Whole-number ticks, even when the entire history is zero.
  const max = large ? Math.ceil(peak / 2) * 2 : peak;
  const left = large ? 10 + 7 * String(max).length : 4;
  const right = width - (large ? 6 : 4);
  const y = (value: number) => base - (base - top) * value / max;
  const ticks = [0, max / 2, max].map(value => ({ value, y: y(value) }));
  const points = values.map((value, i) => ({
    x: values.length === 1 ? right : left + (right - left) * i / (values.length - 1),
    y: y(value), value, daysAgo: values.length - 1 - i,
  }));
  const line = points.map(p => p.x + "," + p.y).join(" ");
  return { height, base, left, right, ticks, points, line };
}
