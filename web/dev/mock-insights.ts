// Mock limits, burn rate and machine stats for the web page: invented numbers, reported by the daemon's own code.
import type { LimitReading } from "../../src/backend/types";
import type { BurnReport, LimitsReport, MachineReport, MachineSample } from "../../src/daemon/protocol";
import { forecast } from "../../src/limits/limits";
import { burnReport } from "../../src/usage/burn";
import type { UsageLine } from "../../src/usage/log";
import { line, MODELS, random } from "./mock-usage";
import { mockRuns } from "./mock-workers";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/** A window's readings: `before` percent used until 3 hours ago (or the window's start), then an even rise to `used`. */
function readings(name: string, minutes: number, resetIn: number, before: number, used: number, now: number) {
  const reset = now + resetIn, start = reset - minutes * MINUTE;
  const recent = Math.max(start, now - 3 * HOUR);
  const read = (at: number, usedPercent: number): LimitReading & { at: number } =>
    ({ at, name, minutes, usedPercent: Math.round(usedPercent), resetsAt: new Date(reset).toISOString() });
  const out: ReturnType<typeof read>[] = [];
  const step = Math.max(5 * MINUTE, (recent - start) / 100);
  for (let at = start; at < recent; at += step) out.push(read(at, (before * (at - start)) / (recent - start)));
  for (let at = recent; at < now - MINUTE; at += 6 * MINUTE) out.push(read(at, before + ((used - before) * (at - recent)) / (now - MINUTE - recent)));
  out.push(read(now - MINUTE, used));
  return out;
}

/** One window in each risk state: ok, tight, over and exhausted. */
export function mockLimits(now = Date.now()): LimitsReport {
  const window = (...a: [string, number, number, number, number]) => forecast(readings(...a, now), now);
  return {
    subscriptions: [
      { backend: "claude", provider: "anthropic", label: "Claude", windows: [
        window("5h", 300, 2 * HOUR, 0, 62), // over in about 1 h 50 min
        window("week", 10_080, 3 * DAY, 38, 39.5), // tight
      ] },
      { backend: "codex", provider: "openai", label: "Codex", windows: [
        window("5h", 300, 1.4 * HOUR, 30, 100), // exhausted
        window("week", 10_080, 1.5 * DAY, 40, 42), // ok
      ] },
      { backend: "opencode", provider: "opencode-go", label: "OpenCode Go", windows: [], note: "OpenCode does not say how much of the plan is used." },
    ],
    generated: new Date(now).toISOString(),
  };
}

/** Three projects and three open workers that ran in the last hour. */
export function mockBurn(space: string, now = Date.now()): BurnReport {
  const rnd = random(5);
  const open = mockRuns(space).views.filter((v) => !v.run.closed && v.run.role === "worker").slice(0, 3);
  const lines: UsageLine[] = [];
  const runs = open.map((v, i) => {
    const m = MODELS[[0, 2, 4][i]!]!;
    const turns = Array.from({ length: 9 - i * 3 }, (_, n) => line({
      at: now - 55 * MINUTE + n * 6 * MINUTE, agent: v.run.agent, role: "worker", work: v.run.work ?? "build", project: v.run.project, m,
      input: Math.floor(2000 + rnd() * 9000), output: Math.floor(1000 + rnd() * 9000), cacheRead: Math.floor(60_000 + rnd() * 200_000),
      cacheWrite: m.backend === "claude" ? 9000 : 0, reasoning: 0, ms: 90_000 }));
    lines.push(...turns);
    return { ...v, turns };
  });
  return burnReport(lines, runs, mockLimits(now), now);
}

/** 24 hours with a quiet night and a busy afternoon. */
export function mockMachine(now = Date.now()): MachineReport {
  const rnd = random(3);
  const at = (t: number): MachineSample => {
    const d = new Date(t), hour = d.getHours() + d.getMinutes() / 60;
    // 0 at night, 1 at 15:00.
    const busy = Math.max(0, Math.cos(((hour - 15) / 9) * (Math.PI / 2))) * (hour > 6 ? 1 : 0);
    const cpu = 4 + busy * 48 + rnd() * (4 + busy * 22);
    const r = (n: number) => Math.round(n * 10) / 10;
    return { t: d.toISOString(), cpuPercent: r(cpu), memPercent: r(41 + busy * 27 + rnd() * 3), diskPercent: r(63 + (t - now + DAY) / DAY),
      load1: r(cpu / 9), watts: r(6 + cpu * 0.5), celsius: r(38 + cpu * 0.45) };
  };
  const last = Math.floor(now / (5 * MINUTE)) * 5 * MINUTE;
  const history = Array.from({ length: 288 }, (_, i) => at(last - (287 - i) * 5 * MINUTE));
  return { host: { os: "Linux (6.12.0, x64)", cores: 12, memBytes: 32 * 2 ** 30, diskBytes: 1000 * 10 ** 9 }, now: at(now), history };
}
