// The `burn` report: the projects and worker runs that used a model in the last 60 minutes. See docs/daemon.md, "Burn rate".
import type { BurnReport, BurnRow, LimitsReport } from "../daemon/protocol";
import type { RunView } from "../workers/report";
import type { UsageLine } from "./log";

const WINDOW_MS = 60 * 60_000;

const tokens = (l: UsageLine) => (l.input ?? 0) + (l.output ?? 0) + (l.cacheRead ?? 0) + (l.cacheWrite ?? 0);
const login = (l: Pick<UsageLine, "backend" | "provider">) => `${l.backend}/${l.provider}`;
const sum = (lines: UsageLine[], of: (l: UsageLine) => number) => lines.reduce((a, l) => a + of(l), 0);

/** The window is one hour, so its sums are rates per hour. */
export function burnReport(lines: Iterable<UsageLine>, runs: RunView[], limits: LimitsReport, now: number): BurnReport {
  const from = new Date(now - WINDOW_MS).toISOString();
  const recent = [...lines].filter((l) => l.t > from);
  const subscription = Map.groupBy(recent.filter((l) => l.auth === "login"), login);

  /** The part of a login's last hour that `own` used: by cost, or by tokens when a turn of the login has no price. */
  const share = (own: UsageLine[], all: UsageLine[]) => {
    const weight = all.every((l) => l.costUsd !== undefined) ? (l: UsageLine) => l.costUsd! : tokens;
    const total = sum(all, weight);
    return total ? sum(own, weight) / total : 0;
  };

  const row = (head: Pick<BurnRow, "kind" | "key" | "label" | "project">, own: UsageLine[]): BurnRow => {
    const priced = own.filter((l) => l.costUsd !== undefined);
    const parts = limits.subscriptions.flatMap((s) => {
      const all = subscription.get(login(s as Pick<UsageLine, "backend" | "provider">)) ?? [];
      const mine = share(own.filter((l) => l.auth === "login" && login(l) === `${s.backend}/${s.provider}`), all);
      return !mine ? [] : s.windows.filter((w) => w.percentPerHour)
        .map((w) => ({ backend: s.backend, provider: s.provider, window: w.name, percentPerHour: Math.round(w.percentPerHour! * mine * 100) / 100 }));
    });
    return {
      ...head, turns: own.length, tokensPerHour: sum(own, tokens),
      ...(priced.length ? { costPerHour: sum(priced, (l) => l.costUsd!) } : {}), unpricedTurns: own.length - priced.length,
      ...(parts.length ? { limits: parts } : {}),
      models: [...Map.groupBy(own, (l) => l.model)].sort((a, b) => b[1].length - a[1].length).map(([m]) => m),
      last: own.reduce((a, l) => (l.t > a ? l.t : a), ""),
    };
  };
  const byTokens = (a: BurnRow, b: BurnRow) => b.tokensPerHour - a.tokensPerHour || a.key.localeCompare(b.key);

  const projects = [...Map.groupBy(recent, (l) => l.project)].map(([p, own]) => row({ kind: "project", key: p, label: p, project: p }, own));
  const workers = runs.flatMap((v) => {
    const own = v.turns.filter((l) => l.t > from);
    return own.length ? [row({ kind: "worker", key: v.run.key, label: v.run.agent, project: v.run.project }, own)] : [];
  });
  return { rows: [...projects.sort(byTokens), ...workers.sort(byTokens)], windowMinutes: 60, generated: new Date(now).toISOString() };
}
