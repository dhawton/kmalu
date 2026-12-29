import { expect, test } from "bun:test";
import type { LimitWindow, LimitsReport, MachineSample } from "../../src/daemon/protocol";
import { clamp, limitPlot, machinePlot, riskLabel, stale, urgentLimit } from "./insights";

const time = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
const window: LimitWindow = {
  name: "5h", minutes: 300, usedPercent: 70, readAt: time(150), resetsAt: time(300),
  pacePercent: 50, projectedPercent: 115, runsOutAt: time(250), risk: "over",
  history: [-10, 0, 100, 150].map(t => ({ t: time(t), usedPercent: 30 })),
};

test("a limit chart starts at the last reset and keeps the latest reading once", () => {
  const plot = limitPlot(window);
  expect(plot.start).toBe(Date.parse(time(0)));
  expect(plot.end).toBe(Date.parse(time(300)));
  expect(plot.readings).toEqual([
    { t: time(0), value: 30 }, { t: time(100), value: 30 }, { t: time(150), value: 70 },
  ]);
  expect(plot.projection).toBe(115);
  expect(clamp(plot.projection!)).toBe(100);
  expect(stale(window, Date.parse(time(180)))).toBe(false);
  expect(stale(window, Date.parse(time(181)))).toBe(true);
});

test("Overview picks an exhausted limit first, then the earliest forecast to run out", () => {
  const report = (...windows: LimitWindow[]): LimitsReport => ({
    generated: time(150), subscriptions: [{ backend: "codex", provider: "demo", label: "Demo", windows }],
  });
  const a = { name: "a", limits: report(window, { ...window, risk: "tight" }) };
  const b = { name: "b", limits: report({ ...window, runsOutAt: time(200) }) };
  expect(urgentLimit([a, b])?.workspace).toBe("b");
  expect(riskLabel(window)).toStartWith("runs out ");
  const exhausted = { ...window, risk: "exhausted" as const, usedPercent: 100 };
  a.limits = report(exhausted);
  expect(urgentLimit([b, a])?.w).toEqual(exhausted);
  expect(riskLabel(exhausted)).toStartWith("resets ");
  expect(urgentLimit([{ name: "empty", limits: report() }])).toBeUndefined();
});

test("machine plots use elapsed time and leave missing hours empty", () => {
  const sample = (minutes: number): MachineSample => ({
    t: time(minutes), cpuPercent: 10, memPercent: 85, diskPercent: 32,
  });
  const plot = machinePlot([sample(-1500), sample(-5), sample(0)], sample(0), "memPercent");
  expect(plot.end - plot.start).toBe(86400_000);
  expect(plot.readings).toEqual([{ t: time(-5), value: 85 }, { t: time(0), value: 85 }]);
});
