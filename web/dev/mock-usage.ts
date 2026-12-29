// Mock model usage for the web page: 90 days of invented turns, added up by the daemon's own `usage` report code.
import type { AgentRole } from "../../src/bus/types";
import type { BackendKind, Provider } from "../../src/backend/types";
import type { UsageAuth, UsageDays, UsageReport } from "../../src/daemon/protocol";
import { buildReport, type UsageLine } from "../../src/usage/log";

interface MockModel {
  model: string; provider: Provider; backend: BackendKind; auth: UsageAuth;
  /** USD per million tokens: input, output, cache read, cache write (the built-in table; the OpenRouter one is invented). Absent: unknown price. */
  price?: [number, number, number, number];
  /** The CLI reports its own cost. */
  cliCost?: boolean;
}

const MODELS: MockModel[] = [
  { model: "claude-opus-5-5", provider: "anthropic", backend: "claude", auth: "login", price: [4, 20, 0.2, 8], cliCost: true },
  { model: "claude-sonnet-5-5", provider: "anthropic", backend: "claude", auth: "login", price: [2, 10, 0.1, 4], cliCost: true },
  { model: "gpt-6.3-astra", provider: "openai", backend: "codex", auth: "login", price: [8, 40, 0.4, 0] },
  { model: "gpt-6.2-sol", provider: "openai", backend: "codex", auth: "api_key", price: [2, 10, 0.1, 0] },
  { model: "opencode-go/glm-5.3-flash", provider: "opencode-go", backend: "opencode", auth: "api_key" },
  { model: "openrouter/deepseek/deepseek-v4.1-flash", provider: "openrouter", backend: "opencode", auth: "api_key", price: [0.3, 1.2, 0.03, 0], cliCost: true },
];

const PROJECTS = ["alpha", "beta", "gamma"];

/** A small seeded random, so every run shows the same data. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}

/** What each mock model is mostly used for, so the page has a pattern to show. */
const WORK: Record<string, string[]> = {
  "claude-opus-5-5": ["hard", "plan", "build"],
  "claude-sonnet-5-5": ["build", "build", "quick", "docs"],
  "gpt-6.3-astra": ["ui", "ui", "hard", "build"],
  "gpt-6.2-sol": ["build", "quick", "scan"],
};
const OTHER_WORK = ["quick", "scan", "docs"];

interface MockTurn {
  at: number; agent: string; role: AgentRole; work: string; project: string; m: MockModel;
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
    const agents: { agent: string; role: AgentRole; work: string; project: string; m: MockModel }[] = [
      { agent: "orch", role: "orchestrator", work: "orchestrator", project: "", m: MODELS[0]! },
    ];
    for (let i = 0; i < workers; i++) {
      const m = back > 45 && i % 3 === 2 ? MODELS[4]! : MODELS[Math.floor(rnd() * MODELS.length)]!;
      const kinds = WORK[m.model] ?? OTHER_WORK;
      agents.push({ agent: "w" + (++workerId % 9 + 1), role: "worker", work: kinds[Math.floor(rnd() * kinds.length)]!,
        project: PROJECTS[Math.floor(rnd() * PROJECTS.length)]!, m });
      if (rnd() < 0.4) agents.push({ agent: "r" + (workerId % 4 + 1), role: "reviewer", work: "review", project: agents.at(-1)!.project, m: MODELS[1]! });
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

function line(t: MockTurn): UsageLine {
  const p = t.m.price;
  const costUsd = p && (t.input * p[0] + t.output * p[1] + t.cacheRead * p[2] + t.cacheWrite * p[3]) / 1e6;
  return { t: new Date(t.at).toISOString(), agent: t.agent, role: t.role, work: t.work, project: t.project, backend: t.m.backend, provider: t.m.provider,
    key: t.m.model, model: t.m.model, auth: t.m.auth, input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite,
    reasoning: t.reasoning, ...(costUsd === undefined ? {} : { costUsd }), costSource: costUsd === undefined ? "unknown" : t.m.cliCost ? "cli" : "builtin",
    ms: t.ms, stop: "done" };
}

let cached: UsageLine[] | undefined;

/** The mock answer to `usage { days }`, made by the daemon's own report code. */
export function mockUsage(days: UsageDays = 30, now = Date.now()): UsageReport {
  cached ??= makeTurns(now).map(line);
  return buildReport(cached, days, now);
}
