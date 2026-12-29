// Mock model usage for the web page: 90 days of invented turns, added up like the daemon's `usage` report.
import type { AgentRole } from "../../src/bus/types";
import type { BackendKind, Provider } from "../../src/backend/types";
import type { UsageAgent, UsageAuth, UsageDays, UsageReport, UsageRow } from "../../src/daemon/protocol";
import { lastDays, localDay } from "../../src/metrics/metrics";

interface MockModel {
  model: string; provider: Provider; backend: BackendKind; auth: UsageAuth;
  /** USD per million tokens: input, output, cache read, cache write. Absent: unknown price. */
  price?: [number, number, number, number];
  /** The CLI reports its own cost. */
  cliCost?: boolean;
}

const MODELS: MockModel[] = [
  { model: "claude-opus-5-5", provider: "anthropic", backend: "claude", auth: "login", price: [5, 25, 0.5, 6.25], cliCost: true },
  { model: "claude-sonnet-5-5", provider: "anthropic", backend: "claude", auth: "login", price: [3, 15, 0.3, 3.75], cliCost: true },
  { model: "gpt-6.3-astra", provider: "openai", backend: "codex", auth: "login", price: [1.25, 10, 0.125, 0] },
  { model: "gpt-6.2-sol", provider: "openai", backend: "codex", auth: "api_key", price: [1.25, 10, 0.125, 0] },
  { model: "glm-5.3-flash", provider: "opencode-go", backend: "opencode", auth: "api_key" },
  { model: "grok-4.7", provider: "openrouter", backend: "opencode", auth: "api_key", price: [3, 15, 0.75, 0], cliCost: true },
];

const PROJECTS = ["alpha", "beta", "gamma"];

/** A small seeded random, so every run shows the same data. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}

interface MockTurn {
  at: number; agent: string; role: AgentRole; project: string; m: MockModel;
  input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; ms: number;
}

function makeTurns(now: number): MockTurn[] {
  const rnd = random(42);
  const turns: MockTurn[] = [];
  let workerId = 0;
  for (let back = 89; back >= 0; back--) {
    const day = new Date(now);
    day.setDate(day.getDate() - back);
    const weekend = day.getDay() === 0 || day.getDay() === 6;
    // Usage grows over the 90 days; weekends are quiet.
    const workers = Math.round((weekend ? 0.5 : 2) + (89 - back) / 25 + rnd() * 2);
    const agents: { agent: string; role: AgentRole; project: string; m: MockModel }[] = [
      { agent: "orch", role: "orchestrator", project: "", m: MODELS[0]! },
    ];
    for (let i = 0; i < workers; i++) {
      const m = back > 45 && i % 3 === 2 ? MODELS[4]! : MODELS[Math.floor(rnd() * MODELS.length)]!;
      agents.push({ agent: "w" + (++workerId % 9 + 1), role: "worker", project: PROJECTS[Math.floor(rnd() * PROJECTS.length)]!, m });
      if (rnd() < 0.4) agents.push({ agent: "r" + (workerId % 4 + 1), role: "reviewer", project: agents.at(-1)!.project, m: MODELS[1]! });
    }
    for (const a of agents) {
      const count = a.role === "orchestrator" ? 6 + Math.floor(rnd() * 12) : 3 + Math.floor(rnd() * 20);
      for (let t = 0; t < count; t++) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 8 + Math.floor(rnd() * 12), Math.floor(rnd() * 60)).getTime();
        if (at > now) continue;
        const cacheRead = Math.floor(20_000 + rnd() * 400_000);
        const output = Math.floor(400 + rnd() * 12_000);
        turns.push({ at, ...a, input: Math.floor(500 + rnd() * 15_000), output, cacheRead,
          cacheWrite: a.m.backend === "claude" ? Math.floor(rnd() * 30_000) : 0,
          reasoning: a.m.backend === "codex" ? Math.floor(output * rnd() * 0.6) : 0,
          ms: Math.floor(8_000 + rnd() * 240_000) });
      }
    }
  }
  return turns.sort((a, b) => a.at - b.at);
}

function cost(t: MockTurn): number | undefined {
  const p = t.m.price;
  if (!p) return undefined;
  return (t.input * p[0] + t.output * p[1] + t.cacheRead * p[2] + t.cacheWrite * p[3]) / 1e6;
}

let cached: MockTurn[] | undefined;

/** The mock answer to `usage { days }`. */
export function mockUsage(days: UsageDays = 30, now = Date.now()): UsageReport {
  cached ??= makeTurns(now);
  const range = lastDays(now, days);
  const inRange = new Set(range);
  const rows = new Map<string, UsageRow>();
  const agents = new Map<string, UsageAgent & { counts: Map<string, number> }>();
  const workers = new Map<string, Set<string>>(range.map(d => [d, new Set()]));
  for (const t of cached) {
    const day = localDay(t.at);
    if (!inRange.has(day)) continue;
    const c = cost(t);
    const key = [day, t.m.model, t.m.backend, t.role, t.project, t.m.auth].join("\0");
    const row = rows.get(key) ?? { day, model: t.m.model, provider: t.m.provider, backend: t.m.backend, role: t.role, project: t.project, auth: t.m.auth,
      turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, unpricedTurns: 0, cliCostTurns: 0, ms: 0 };
    rows.set(key, row);
    row.turns++; row.input += t.input; row.output += t.output; row.cacheRead += t.cacheRead; row.cacheWrite += t.cacheWrite;
    row.reasoning += t.reasoning; row.ms += t.ms;
    if (c === undefined) row.unpricedTurns++;
    else { row.costUsd += c; if (t.m.cliCost) row.cliCostTurns++; }
    if (t.role === "worker") workers.get(day)!.add(t.agent);
    const akey = t.agent + "\0" + t.project;
    const iso = new Date(t.at).toISOString();
    const a = agents.get(akey) ?? { agent: t.agent, role: t.role, project: t.project, models: [], turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      costUsd: 0, unpricedTurns: 0, first: iso, last: iso, counts: new Map<string, number>() };
    agents.set(akey, a);
    a.turns++; a.input += t.input; a.output += t.output; a.cacheRead += t.cacheRead; a.cacheWrite += t.cacheWrite; a.last = iso;
    if (c === undefined) a.unpricedTurns++; else a.costUsd += c;
    a.counts.set(t.m.model, (a.counts.get(t.m.model) ?? 0) + 1);
  }
  return {
    days: range,
    rows: [...rows.values()].sort((a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model)),
    workersPerDay: Object.fromEntries([...workers].map(([d, s]) => [d, s.size])),
    agents: [...agents.values()].sort((a, b) => b.last.localeCompare(a.last)).map(({ counts, ...a }) =>
      ({ ...a, models: [...counts].sort((x, y) => y[1] - x[1]).map(([m]) => m) })),
    pricesAsOf: "2026-12-29",
    generated: new Date(now).toISOString(),
  };
}
