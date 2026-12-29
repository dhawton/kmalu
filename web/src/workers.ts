import type { WorkerRecord, WorkerTurn } from "../../src/daemon/protocol";
import type { Tagged } from "./store";
import { tokens, totals, unpriced, type Daily } from "./usage";

export const columns = {
  title: "Title", project: "Project", role: "Role", outcome: "Outcome", pr: "PR", closed: "Closed",
  duration: "Duration", models: "Models", tokens: "Tokens", costUsd: "Est. cost",
};
export type Sort = keyof typeof columns;
export const filters = { project: "projects", role: "roles", model: "models", outcome: "outcomes" };
type Filter = keyof typeof filters;
export type Selection = Record<Filter | "search", string>;

export function options(rows: WorkerRecord[], key: Filter) {
  return [...new Set(rows.flatMap(w => key === "model" ? w.models : [w[key] || (key === "outcome" ? "unknown" : "Other")]))].sort();
}

const elapsed = (w: WorkerRecord, now: number) => (w.closed ? Date.parse(w.closed) : now) - Date.parse(w.started);
export function duration(w: WorkerRecord, now: number) {
  const seconds = Math.max(0, Math.floor(elapsed(w, now) / 1000));
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return seconds + "s";
  if (minutes < 60) return minutes + "m " + seconds % 60 + "s";
  return Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
}

function value(w: WorkerRecord, key: Sort) {
  switch (key) {
    case "tokens": return tokens(w);
    case "duration": return elapsed(w, 0);
    case "models": return w.models.join(", ");
    case "pr": return w.pr?.number ?? 0;
    default: return w[key] ?? "";
  }
}

// Group by the reader's local close date. Sorting never moves a run into another day.
export function closedDays(rows: Tagged<WorkerRecord>[], filter: Selection, key: Sort, ascending: boolean) {
  const search = filter.search.trim().toLowerCase();
  const days = new Map<string, Tagged<WorkerRecord>[]>();
  for (const w of rows) {
    if ((filter.project && (w.project || "Other") !== filter.project) || (filter.role && w.role !== filter.role)
      || (filter.model && !w.models.includes(filter.model)) || (filter.outcome && (w.outcome ?? "unknown") !== filter.outcome)
      || ![w.title, w.agent, w.branch].some(s => s?.toLowerCase().includes(search))) continue;
    const date = new Date(w.closed!);
    const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-");
    if (!days.has(day)) days.set(day, []);
    days.get(day)!.push(w);
  }
  for (const group of days.values()) group.sort((a, b) => {
    if (key === "costUsd" && unpriced(a) !== unpriced(b)) return unpriced(a) ? 1 : -1;
    const x = value(a, key), y = value(b, key);
    const delta = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "en", { numeric: true });
    return (ascending ? delta : -delta) || b.closed!.localeCompare(a.closed!);
  });
  return [...days].sort(([a], [b]) => b.localeCompare(a));
}

export function sumRuns(rows: WorkerRecord[]) {
  const sum = totals();
  for (const w of rows) {
    sum.input += w.input;
    sum.output += w.output;
    sum.costUsd += w.costUsd;
    sum.turns += w.turns;
    sum.unpricedTurns += w.unpricedTurns;
  }
  return sum;
}

export function sparkline(turns: WorkerTurn[]) {
  const values = turns.slice(-50).map(tokens);
  const max = Math.max(1, ...values);
  if (values.length === 1) return "49,2 51,2";
  return values.map((n, i) => (i * 100 / Math.max(1, values.length - 1)) + "," + (28 - n * 26 / max)).join(" ");
}

export const timeLabel = (t: string) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
export const stamp = (t: string) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " · " + timeLabel(t);

export function turnSeries(turns: WorkerTurn[], running: boolean) {
  const sum = totals();
  return turns.map((turn, i): Daily & { model: string; changed: boolean } => {
    sum.turns++;
    sum.input += turn.input;
    sum.output += turn.output;
    if (turn.costUsd === undefined) sum.unpricedTurns++;
    else sum.costUsd += turn.costUsd;
    return {
      ...sum, input: running ? sum.input : turn.input, output: running ? sum.output : turn.output,
      day: turn.t, workers: 0, parts: new Map(), model: turn.model, changed: i > 0 && turn.model !== turns[i - 1]!.model,
    };
  });
}

// Turn ends can be minutes or hours apart. Each pointer target extends halfway to its neighbours.
export function turnPositions(times: string[]) {
  const start = Date.parse(times[0]!);
  const span = Date.parse(times.at(-1)!) - start;
  const points = times.map((t, i) => span ? (Date.parse(t) - start) * 100 / span : (i + .5) * 100 / times.length);
  return points.map((x, i) => {
    const left = i ? (points[i - 1]! + x) / 2 : 0;
    const right = i + 1 < points.length ? (points[i + 1]! + x) / 2 : 100;
    return { x, cell: { left: left + "%", width: right - left + "%" }, offset: (right > left ? (x - left) * 100 / (right - left) : 0) + "%" };
  });
}
