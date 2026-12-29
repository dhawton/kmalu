import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LimitReading } from "../backend/types";
import { forecast, LimitLog } from "./limits";

const dir = mkdtempSync(join(tmpdir(), "limits-"));
afterAll(() => rmSync(dir, { force: true, recursive: true }));

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const MIN = 60_000, HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const RESET = NOW + 2 * HOUR;
const reading = (usedPercent: number, reset = RESET): LimitReading => ({ name: "5h", minutes: 300, usedPercent, resetsAt: iso(reset) });
const point = (ago: number, used: number, reset = RESET) => ({ ...reading(used, reset), at: NOW - ago });
const claude = { backend: "claude", provider: "anthropic" } as const;

describe("forecast", () => {
  test("pace, rate, projection and run-out time", () => {
    // 20% in 2 hours: 10% per hour, 2 hours to go.
    expect(forecast([point(2 * HOUR, 30), point(HOUR, 41), point(0, 50)], NOW)).toMatchObject({ pacePercent: 60, percentPerHour: 10, projectedPercent: 70, risk: "ok" });
    expect(forecast([point(2 * HOUR, 45), point(0, 65)], NOW)).toMatchObject({ projectedPercent: 85, risk: "tight" });
    const over = forecast([point(HOUR, 40), point(0, 70)], NOW);
    expect(over).toMatchObject({ projectedPercent: 130, risk: "over", runsOutAt: iso(NOW + HOUR) });
    expect(forecast([point(2 * HOUR, 60), point(0, 80)], NOW)).toMatchObject({ projectedPercent: 100, risk: "over", runsOutAt: iso(RESET) });
    expect(forecast([point(HOUR, 50), point(0, 50)], NOW)).toMatchObject({ percentPerHour: 0, projectedPercent: 50, risk: "ok" });
  });

  test("exhausted needs one reading only", () => {
    const w = forecast([point(0, 100)], NOW);
    expect(w).toMatchObject({ risk: "exhausted", resetsAt: iso(RESET) });
    expect(w.runsOutAt).toBeUndefined();
  });

  test("unknown: one reading, readings too close or too old, no reset time, or a window that is over", () => {
    for (const points of [[point(0, 50)], [point(5 * MIN, 40), point(0, 50)], [point(9 * HOUR, 10), point(4 * HOUR, 50)],
      [point(HOUR, 40), point(0, 50)].map(({ resetsAt: _r, ...p }) => p)]) {
      const w = forecast(points, NOW);
      expect(w.risk).toBe("unknown");
      expect(w.projectedPercent).toBeUndefined();
    }
    const over = forecast([point(2 * HOUR, 90, NOW - HOUR), point(HOUR + MIN, 100, NOW - HOUR)], NOW);
    expect(over.risk).toBe("unknown");
    expect(over.pacePercent).toBeUndefined();
  });

  test("only the last 3 hours make the rate; the history is thinned and keeps both ends", () => {
    const week = Array.from({ length: 1000 }, (_, i) => ({ ...point((999 - i) * 10 * MIN, i < 981 ? 0 : (i - 981) * 0.5), minutes: 10_080 }));
    const w = forecast(week, NOW);
    expect(w.percentPerHour).toBe(3);
    expect(w.history).toHaveLength(200);
    expect(w.history[0]!.t).toBe(iso(NOW - 999 * 10 * MIN));
    expect(w.history.at(-1)).toEqual({ t: iso(NOW), usedPercent: 9 });
  });
});

describe("limit log", () => {
  const make = (name: string) => {
    const clock = { now: NOW - 3 * HOUR };
    const bad: string[] = [];
    const file = join(dir, name);
    const log = new LimitLog(file, () => clock.now, (l) => bad.push(l));
    const add = (used: number, reset = RESET, wait = 10 * MIN) => { clock.now += wait; log.add(claude, [reading(used, reset)]); };
    const window = (l = log) => l.report([claude]).subscriptions[0]!.windows[0]!;
    return { clock, bad, file, log, add, window };
  };

  test("one wrong reading is dropped; two in a row are a reset with a new history", () => {
    const { add, window } = make("reset.jsonl");
    add(40);
    add(50);
    add(0, RESET + 9 * HOUR);
    expect(window()).toMatchObject({ usedPercent: 50, resetsAt: iso(RESET) });
    add(55);
    expect(window().history.map((h) => h.usedPercent)).toEqual([40, 50, 55]);
    add(2, RESET + 5 * HOUR);
    expect(window().usedPercent).toBe(55);
    add(4, RESET + 5 * HOUR + MIN);
    expect(window()).toMatchObject({ usedPercent: 4, resetsAt: iso(RESET + 5 * HOUR + MIN) });
    expect(window().history.map((h) => h.usedPercent)).toEqual([2, 4]);
  });

  test("two different wrong readings are no reset; a drop with the same reset time needs two readings; rounding is no drop", () => {
    const { add, window } = make("odd.jsonl");
    add(50);
    add(1, RESET + 9 * HOUR);
    add(30, RESET + 90 * HOUR);
    expect(window().usedPercent).toBe(50);
    add(49);
    expect(window().history).toHaveLength(2);
    add(10);
    expect(window().usedPercent).toBe(49);
    add(11);
    expect(window().history.map((h) => h.usedPercent)).toEqual([10, 11]);
  });

  test("an unused window may move its reset time", () => {
    const { add, window } = make("unused.jsonl");
    for (let i = 0; i < 4; i++) add(0, RESET + i * HOUR, HOUR);
    expect(window()).toMatchObject({ usedPercent: 0, risk: "ok", resetsAt: iso(RESET + 3 * HOUR) });
  });

  test("one reading a minute per login, a private file, and the same state after a restart", () => {
    const { add, window, file, clock, log } = make("file.jsonl");
    add(10);
    add(20, RESET, 30_000);
    add(30);
    log.add({ backend: "codex", provider: "openai" }, [reading(5)]);
    log.add({ backend: "codex", provider: "openai" }, undefined);
    log.add(claude, []);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(3);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const again = new LimitLog(file, () => clock.now);
    again.load();
    expect(window(again)).toEqual(window());
    expect(window(again).history).toHaveLength(2);
  });

  test("the start drops readings over 35 days and bad lines", () => {
    const { file, log, bad, clock } = make("old.jsonl");
    const line = (days: number) => JSON.stringify({ t: iso(clock.now - days * 24 * HOUR), ...claude, windows: [reading(5)] }) + "\n";
    writeFileSync(file, line(36) + "nope\n{}\n" + line(34));
    log.load();
    expect(bad).toHaveLength(2);
    expect(readFileSync(file, "utf8")).toBe(line(34));
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a file that cannot be written does not throw", () => {
    const bad: string[] = [];
    const log = new LimitLog(join(dir, "none", "x.jsonl"), () => NOW, (l) => bad.push(l));
    log.add(claude, [reading(5)]);
    expect(bad).toHaveLength(1);
    expect(log.report([claude]).subscriptions[0]!.windows).toHaveLength(1);
  });

  test("the report lists every login: short windows first, a note without a window, and no window the provider dropped", () => {
    const { log, clock } = make("report.jsonl");
    clock.now = NOW - HOUR;
    log.add(claude, [{ name: "week", minutes: 10_080, usedPercent: 5, resetsAt: iso(NOW + 90 * HOUR) }, reading(9), { ...reading(1, NOW - MIN), name: "old" }]);
    clock.now = NOW;
    log.add(claude, [{ name: "week", minutes: 10_080, usedPercent: 5, resetsAt: iso(NOW + 90 * HOUR) }, reading(9)]);
    const r = log.report([claude, { backend: "codex", provider: "openai" }, { backend: "opencode", provider: "opencode-go" }]);
    expect(r.subscriptions.map((s) => [s.label, s.windows.map((w) => w.name)])).toEqual([["Claude", ["5h", "week"]], ["Codex", []], ["OpenCode Go", []]]);
    expect(r.subscriptions.map((s) => !!s.note)).toEqual([false, true, true]);
  });
});
