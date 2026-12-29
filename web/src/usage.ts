import type { UsageDays, UsageModelTotals, UsageReport, UsageRow } from "../../src/daemon/protocol";

export type Range = UsageDays | 24;
export const ranges: Range[] = [24, 7, 14, 30, 90];
const palette = ["mint", "purple", "blue", "amber", "cyan", "red"];
export const color = (i: number) => palette[i] ? `var(--${palette[i]})`
  : `light-dark(hsl(${i * 137.5} 65% 36%), hsl(${i * 137.5} 75% 73%))`;
export const groups = { model: "Model", use: "Use", project: "Project", role: "Role" };
export type Group = keyof typeof groups;
const uses = new Map(Object.entries({
  plan: "Plan", hard: "Hard", build: "Build", quick: "Quick", scan: "Scan", docs: "Docs", ui: "UI",
  review: "Review", orchestrator: "Orchestrator", summary: "Summaries",
}));
const useLabel = (work: string) => work ? uses.get(work) ?? work : "Not recorded";
export const wider = (days: Range) => days === 24 ? undefined : ranges.find((n): n is UsageDays => n !== 24 && n >= days * 2);

export function totals() {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    turns: 0, costUsd: 0, unpricedTurns: 0, cliCostTurns: 0, login: false,
  };
}
type Aggregate = ReturnType<typeof totals>;
// The daemon reports reasoning and the cost source per row, but not per agent.
type RowDetails = Pick<UsageRow, "reasoning" | "cliCostTurns">;
export type Totals = UsageModelTotals & Partial<RowDetails> & { login?: boolean };
export type Breakdown = Totals & {
  name: string; workspace?: string; project?: string; models?: string[]; use?: string;
  byDay?: Record<string, UsageModelTotals>; color?: string;
};
export type Column = "name" | "use" | "input" | "output" | "cacheRead" | "cacheWrite" | "turns" | "costUsd";
export const tokens = (row: Pick<Totals, "input" | "output">) => row.input + row.output;
const byTokens = (a: Breakdown, b: Breakdown) => tokens(b) - tokens(a);

function add(to: Aggregate, row: UsageModelTotals & Partial<RowDetails & Pick<UsageRow, "auth">>) {
  to.input += row.input;
  to.output += row.output;
  to.reasoning += row.reasoning ?? 0;
  to.cacheRead += row.cacheRead;
  to.cacheWrite += row.cacheWrite;
  to.turns += row.turns;
  to.costUsd += row.costUsd;
  to.cliCostTurns += row.cliCostTurns ?? 0;
  to.unpricedTurns += row.unpricedTurns;
  to.login ||= row.auth === "login";
}

type Bucket = Omit<Breakdown, "byDay"> & Aggregate & { byDay?: Record<string, Aggregate> };
function bucket(map: Map<string, Bucket>, key: string, name: string, workspace?: string) {
  let item = map.get(key);
  if (!item) {
    item = { ...totals(), name, workspace };
    map.set(key, item);
  }
  return item;
}

function addWithDay(to: Bucket, row: UsageRow) {
  add(to, row);
  const days = to.byDay ??= {};
  add(days[row.day] ??= totals(), row);
}

function dailyBuckets(days: string[]) {
  return new Map(days.map(day => [day, { ...totals(), day, workers: 0, parts: new Map<string, Bucket>() }]));
}

// The hourly request covers just the current window. While the page is open, keep totals
// for completed hours that roll out of it. Never compare a partial window or a gap.
export type PastHour = UsageModelTotals & { hour: string; workers: Set<string> };
export function pastHours(past: PastHour[], last: UsageReport, current: UsageReport): PastHour[] {
  const first = current.days[0]!;
  if (first === last.days[0]) return past;
  // A repeated local hour is a single bucket. Its totals cannot be split across windows.
  if (current.days.length !== 24 || last.days.length !== 24) return [];
  const expired = new Map(last.days.slice(0, -1).filter(h => h < first)
    .map(hour => [hour, { ...totals(), hour, workers: new Set<string>() }]));
  for (const row of last.rows) {
    const part = expired.get(row.day);
    if (part) add(part, row);
  }
  for (const agent of last.agents) if (agent.role === "worker") {
    for (const hour of Object.keys(agent.byDay ?? {})) expired.get(hour)?.workers.add(agent.agent);
  }
  const buckets = [...past, ...expired.values()].slice(-24);
  let next = Date.parse(first + ":00Z");
  for (let i = buckets.length - 1; i >= 0; i--) {
    next -= 3_600_000;
    if (Date.parse(buckets[i]!.hour + ":00Z") !== next) return buckets.slice(i + 1);
  }
  return buckets;
}

export interface Source {
  workspace: string;
  report: UsageReport;
  history?: UsageReport;
  past?: PastHour[];
}

// The larger report ends today too. Take exactly the preceding window, even for 30 → 90.
function previous(sources: Source[]) {
  const result = totals();
  let workers: number | undefined = 0;
  for (const { report, history, past } of sources) {
    if (report.unit === "hour") {
      if (past?.length !== 24) return;
      for (const hour of past) add(result, hour);
      if (workers !== undefined) workers += new Set(past.flatMap(h => [...h.workers])).size;
      continue;
    }
    const n = report.days.length;
    if (!history || history.days.length < 2 * n || history.days.at(-1) !== report.days.at(-1)) return;
    const days = new Set(history.days.slice(-2 * n, -n));
    for (const row of history.rows) if (days.has(row.day)) add(result, row);
    // Daily counts cannot be summed. Only subtract per-agent turns if the two windows cover the whole report.
    if (history.days.length !== 2 * n) {
      workers = undefined;
    } else if (workers !== undefined) {
      const current = new Map(report.agents.filter(a => a.role === "worker").map(a => [a.agent + "\0" + a.project, a.turns]));
      workers += new Set(history.agents.filter(a => a.role === "worker" &&
        a.turns > (current.get(a.agent + "\0" + a.project) ?? 0)).map(a => a.agent)).size;
    }
  }
  if (result.turns) return { ...result, workers };
}

export function summarize(sources: Source[], group: Group, trendModel = "") {
  const total = totals();
  const models = new Map<string, {
    total: Bucket; uses: Map<string, Bucket>; projects: Map<string, Bucket>; agents: Breakdown[];
  }>();
  const projects = new Map<string, Bucket>();
  const agents: Breakdown[] = [];
  const daily = dailyBuckets(sources[0]?.report.days ?? []);
  const series = new Map<string, Bucket>();
  let workers = 0;
  for (const { workspace, report } of sources) {
    for (const d of daily.values()) d.workers += report.workersPerDay[d.day] ?? 0;
    const logins = new Set<string>();
    const apiKeys = new Set<string>();
    for (const row of report.rows) {
      const project = workspace + "\0" + row.project;
      add(total, row);
      addWithDay(bucket(projects, project, row.project, workspace), row);
      let model = models.get(row.model);
      if (!model) {
        model = { total: { ...totals(), name: row.model }, uses: new Map(), projects: new Map(), agents: [] };
        models.set(row.model, model);
      }
      const work = row.work ?? "";
      addWithDay(model.total, row);
      add(bucket(model.uses, work, useLabel(work)), row);
      add(bucket(model.projects, project, row.project || "Other", workspace), row);
      (row.auth === "login" ? logins : apiKeys).add([row.role, row.project, row.model].join("\0"));

      // Only token and cost trends can be filtered. Daily worker counts cover all models.
      if (trendModel && row.model !== trendModel) continue;
      const day = daily.get(row.day)!;
      const key = group === "project" ? project : group === "use" ? work : row[group];
      const label = group === "use" ? useLabel(work) : row[group] || "Other";
      const scope = group === "project" ? workspace : undefined;
      add(day, row);
      add(bucket(series, key, label, scope), row);
      add(bucket(day.parts, key, label, scope), row);
    }
    const active = new Set<string>();
    for (const a of report.agents) {
      // The report has auth on rows only. A shared model with both kinds is ambiguous.
      const login = (model: string) => {
        const key = [a.role, a.project, model].join("\0");
        return logins.has(key) && !apiKeys.has(key);
      };
      const identity = { name: a.agent, workspace, project: a.project, use: useLabel(a.work) };
      for (const [model, part] of Object.entries(a.byModel ?? {})) {
        models.get(model)?.agents.push({ ...part, ...identity, login: login(model) });
      }
      if (a.role === "worker") {
        active.add(a.agent);
        agents.push({ ...a, ...identity, login: a.models.some(login) });
      }
    }
    workers += active.size;
  }
  const keys = [...series.keys()].sort((a, b) => tokens(series.get(b)!) - tokens(series.get(a)!));
  // Assign colors before sorting the tables or filtering the main trends.
  const modelRows = [...models.values()].map(m => m.total);
  for (const rows of [modelRows, [...projects.values()], [...agents]]) {
    rows.sort(byTokens).forEach((row, i) => row.color = color(i));
  }
  const seriesColor = (key: string, i: number) =>
    (group === "model" ? models.get(key)?.total.color : group === "project" ? projects.get(key)?.color : undefined) ?? color(i);
  return {
    total: { ...total, workers }, previous: previous(sources),
    models: [...models.values()].map(model => ({
      ...model.total,
      details: {
        uses: [...model.uses.values()].sort(byTokens),
        projects: [...model.projects.values()].sort(byTokens),
        agents: model.agents.sort(byTokens).slice(0, 5),
      },
    })),
    projects: [...projects.values()], agents,
    days: [...daily.values()], series: keys.map((key, i) => ({ ...series.get(key)!, key, color: seriesColor(key, i) })),
  };
}

export type Summary = ReturnType<typeof summarize>;
export type Daily = Summary["days"][number];
export type Series = Pick<Summary["series"][number], "key" | "name" | "workspace" | "color" | "turns" | "unpricedTurns">;

// Use the table order for both plots. Keep the remaining workers in the daily totals.
export function sectionTrends(rows: Breakdown[], days: string[], limit = rows.length) {
  const daily = dailyBuckets(days);
  const series = new Map<string, Bucket>();
  for (const [i, row] of rows.entries()) {
    if (!row.byDay) return;
    const other = i >= limit;
    const key = other ? "other" : JSON.stringify([row.workspace, row.name, row.project]);
    const name = row.project === undefined ? row.name || "Other" : row.name + " / " + (row.project || "Other");
    const part = bucket(series, key, other ? "Other" : name, other ? undefined : row.workspace);
    part.color = other ? "var(--muted)" : row.color;
    for (const [date, amounts] of Object.entries(row.byDay)) {
      const day = daily.get(date)!;
      add(day, amounts);
      add(part, amounts);
      add(bucket(day.parts, key, part.name, part.workspace), amounts);
    }
  }
  return {
    days: [...daily.values()],
    series: [...series].map(([key, part]) => ({ ...part, key, color: part.color ?? "var(--sub)" })),
  };
}
export const unpriced = (row: UsageModelTotals) => row.turns > 0 && row.unpricedTurns === row.turns;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const short = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const compact = (value: number) => short.format(value);
export const count = (value: number) => value.toLocaleString("en-US");
export const money = (value: number) => value > 0 && value < 0.01 ? "<$0.01" : usd.format(value);
export const estimated = (row: UsageModelTotals) => unpriced(row) ? "unknown" : money(row.costUsd);
export function costSource(row: Totals) {
  const cli = row.cliCostTurns;
  if (cli === undefined || !row.turns || unpriced(row)) return "";
  const fromRates = row.turns - row.unpricedTurns - cli;
  if (!cli) return "From rates";
  if (!fromRates) return "CLI reported";
  return `${count(cli)} CLI · ${count(fromRates)} from rates`;
}
const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
// Hour keys are already local to the daemon. A browser in a different time zone must not shift them.
export const hourly = (days: string[]) => days[0]?.includes("T");
export const dateLabel = (day: string) => date.format(new Date(day.slice(0, 10))) + (day.includes("T") ? " " + day.slice(11) + ":00" : "");
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" });
export function change(value: number, old?: number) {
  if (old === undefined) return "";
  if (!old) return value ? "New" : "0%";
  return percent.format((value - old) / old);
}

export function sorted(rows: Breakdown[], column: Column, ascending: boolean) {
  return [...rows].sort((a, b) => {
    if (column === "costUsd" && unpriced(a) !== unpriced(b)) return unpriced(a) ? 1 : -1;
    const delta = column === "name" || column === "use"
      ? (a[column] ?? "").localeCompare(b[column] ?? "", "en", { numeric: true }) : a[column] - b[column];
    return (ascending ? delta : -delta) || a.name.localeCompare(b.name);
  });
}
