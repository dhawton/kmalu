import type { LimitWindow, LimitsReport, MachineSample } from "../../src/daemon/protocol";
import { stamp } from "./workers";

export const clamp = (n: number) => Math.min(100, Math.max(0, n));
export const percent = (n: number) => Math.round(n * 10) / 10 + "%";
export const stale = (w: LimitWindow, now: number) => now - Date.parse(w.readAt) > 30 * 60_000;
export const riskColor = { unknown: "sub", ok: "green", tight: "amber", over: "red", exhausted: "red" };

export function riskLabel(w: LimitWindow) {
  if (w.risk === "exhausted") return w.resetsAt ? "resets " + stamp(w.resetsAt) : "exhausted";
  if (w.risk === "over") return w.runsOutAt ? "runs out " + stamp(w.runsOutAt) : "over limit at reset";
  return w.risk === "unknown" ? "no forecast" : w.risk;
}

const priority = { unknown: 0, ok: 1, tight: 2, over: 3, exhausted: 4 };
export function urgentLimit(spaces: { name: string; limits?: LimitsReport }[]) {
  const limits = spaces.flatMap(s => s.limits?.subscriptions.flatMap(sub =>
    sub.windows.map(w => ({ workspace: s.name, label: sub.label, w }))) ?? []);
  return limits.sort(({ w: a }, { w: b }) => priority[b.risk] - priority[a.risk]
    || (Date.parse(a.runsOutAt ?? "") || Infinity) - (Date.parse(b.runsOutAt ?? "") || Infinity)
    || (b.projectedPercent ?? b.usedPercent) - (a.projectedPercent ?? a.usedPercent))[0];
}

export interface Reading { t: string; value: number }
export interface Plot {
  start: number;
  end: number;
  readings: Reading[];
  pace?: number;
  projection?: number;
  maxGap?: number;
}

export function limitPlot(w: LimitWindow): Plot {
  const at = Date.parse(w.readAt);
  const reset = Date.parse(w.resetsAt ?? "");
  const end = reset > at ? reset : at;
  const start = w.minutes && reset > at ? Math.min(at, end - w.minutes * 60_000)
    : Date.parse(w.history[0]?.t ?? w.readAt);
  const readings = w.history.filter(p => Date.parse(p.t) >= start && Date.parse(p.t) < at)
    .map(p => ({ t: p.t, value: p.usedPercent }));
  readings.push({ t: w.readAt, value: w.usedPercent });
  return { start, end, readings, pace: w.pacePercent, projection: w.projectedPercent };
}

export function machinePlot(history: MachineSample[], now: MachineSample, key: "cpuPercent" | "memPercent" | "diskPercent"): Plot {
  const end = Date.parse(now.t);
  const start = end - 24 * 3600_000;
  const readings = history.filter(p => Date.parse(p.t) >= start && Date.parse(p.t) < end)
    .map(p => ({ t: p.t, value: p[key] }));
  readings.push({ t: now.t, value: now[key] });
  return { start, end, readings, maxGap: 5 * 60_000 };
}
