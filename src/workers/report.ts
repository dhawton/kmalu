// The worker history answers (`workers`, `worker`, `worker_history`): runs from the worker log, joined with their turns
// from the usage log and their entries from the session files.
import { ORCH } from "../bus/types";
import type { TranscriptEntry, UsageModelTotals, WorkerDetail, WorkerRecord, WorkersReport, WorkerTurn } from "../daemon/protocol";
import { maskSecrets } from "../session/redact";
import { addTurn, type UsageLine } from "../usage/log";
import { oneLine } from "../view/model";
import { runKey, workerCutoff, type WorkerRun } from "./log";
import { taskList } from "./tasks";

/** A run with its turns and the time window of its chat log. */
export interface RunView {
  run: WorkerRun;
  recorded: boolean;
  /** Oldest first. */
  turns: UsageLine[];
  /** ISO times of the first and the last chat entry that can be the run's. No `to`: the run is open. */
  from: string;
  to?: string;
}

export type Live = NonNullable<WorkerRecord["live"]>;

/** The first turn of a usage-only run began this long before its line, plus the turn's own length. */
const SLACK_MS = 5000;

/**
 * Every run, each with only the turns between its start and its close. Agents with turns in the last 30 days that are
 * older than their first record (or that have none) ran before kmalu kept records: they get a closed run each.
 */
export function listRuns(runs: WorkerRun[], lines: Iterable<UsageLine>, now: number): RunView[] {
  const byAgent = new Map<string, UsageLine[]>();
  for (const l of lines) {
    if (l.role === "orchestrator" || l.agent === ORCH) continue;
    const list = byAgent.get(l.agent);
    if (list) list.push(l);
    else byAgent.set(l.agent, [l]);
  }
  for (const list of byAgent.values()) list.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  const first = new Map<string, string>();
  const out = runs.map((run): RunView => {
    if (!(first.get(run.agent)! <= run.started)) first.set(run.agent, run.started);
    return {
      run, recorded: true, from: run.started, ...(run.closed ? { to: run.closed } : {}),
      turns: (byAgent.get(run.agent) ?? []).filter((l) => l.t >= run.started && (!run.closed || l.t <= run.closed)),
    };
  });
  const cut = workerCutoff(now);
  for (const [agent, all] of byAgent) {
    const until = first.get(agent);
    const byProject = Map.groupBy(until ? all.filter((l) => l.t < until) : all, (l) => l.project);
    for (const [project, turns] of byProject) {
      const start = turns[0]!, last = turns.at(-1)!;
      if (last.t < cut) continue;
      // A summary has its own model call and says nothing about the run's role or work.
      const own = turns.findLast((l) => l.work !== "summary") ?? last;
      out.push({
        run: { key: runKey(agent, start.t), agent, role: own.role === "reviewer" ? "reviewer" : "worker", project, title: "",
          ...(own.work && own.work !== "summary" ? { work: own.work } : {}), started: start.t, closed: last.t },
        recorded: false, turns, to: last.t,
        // A usage line has the time of the turn's end. The chat log begins with the turn's input.
        from: new Date(Date.parse(start.t) - start.ms - SLACK_MS).toISOString(),
      });
    }
  }
  return out;
}

const modelTotals = (turns: UsageLine[]) => {
  const byModel: Record<string, UsageModelTotals> = {};
  for (const l of turns) addTurn(byModel, l.model, l);
  return byModel;
};

export function toRecord(v: RunView, live?: Live): WorkerRecord {
  const { brief: _brief, ...run } = v.run;
  const byModel = modelTotals(v.turns);
  const total: Record<string, UsageModelTotals> = {};
  for (const l of v.turns) addTurn(total, "", l);
  return {
    ...run,
    ...(live && !run.closed ? { live } : {}),
    models: Object.entries(byModel).sort((a, b) => b[1].turns - a[1].turns).map(([m]) => m),
    ...(total[""] ?? { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpricedTurns: 0 }),
    recorded: v.recorded,
  };
}

export function workersReport(views: RunView[], live: (run: WorkerRun) => Live | undefined): WorkersReport {
  const records = views.map((v) => toRecord(v, v.run.closed ? undefined : live(v.run)));
  const active = (r: WorkerRecord) => r.live?.lastActivity ?? r.started;
  return {
    open: records.filter((r) => !r.closed).sort((a, b) => active(b).localeCompare(active(a))),
    closed: records.filter((r) => r.closed).sort((a, b) => b.closed!.localeCompare(a.closed!)),
  };
}

/** `entries`: the run's chat log. */
export function workerDetail(v: RunView, entries: TranscriptEntry[], live?: Live): WorkerDetail {
  const tasks = taskList(entries);
  return {
    worker: toRecord(v, live),
    ...(v.run.brief ? { brief: v.run.brief } : {}),
    byModel: modelTotals(v.turns),
    turns: v.turns.map((l): WorkerTurn => ({
      t: l.t, model: l.model, ...(l.work ? { work: l.work } : {}),
      input: l.input ?? 0, output: l.output ?? 0, cacheRead: l.cacheRead ?? 0, cacheWrite: l.cacheWrite ?? 0,
      ...(l.costUsd !== undefined ? { costUsd: l.costUsd } : {}),
    })),
    transcript: entries.length > 0,
    ...(tasks ? { tasks } : {}),
  };
}

/** The entries in the run's time. A session file holds every run of its agent id. */
export const runEntries = (entries: TranscriptEntry[], v: Pick<RunView, "from" | "to">) =>
  entries.filter((e) => e.ts >= v.from && (!v.to || e.ts <= v.to));

/**
 * One page of a run's chat log: the newest `limit` entries (default 200, at most 500), or those before `before`. The
 * next page asks for what is before the oldest `ts` here, so a page never starts in the middle of entries with one `ts`.
 */
export function historyPage(entries: TranscriptEntry[], before?: string, limit = 200): { entries: TranscriptEntry[]; more: boolean } {
  const max = Math.min(Math.max(Math.floor(limit) || 1, 1), 500);
  const older = before === undefined ? entries : entries.filter((e) => e.ts < before);
  let from = Math.max(older.length - max, 0);
  if (from > 0 && older[from - 1]!.ts === older[from]!.ts) {
    const ts = older[from]!.ts;
    const next = older.findIndex((e, i) => i > from && e.ts !== ts);
    // The whole page has one time: take all entries of that time, also over the limit.
    from = next < 0 ? older.findIndex((e) => e.ts === ts) : next;
  }
  return { entries: older.slice(from), more: from > 0 };
}

/** An entry that says what the agent does: a tool call or a text. */
export const isStep = (e: TranscriptEntry) => e.type === "tool_call" || (e.type === "assistant" && !!e.text.trim());

/** One line on the last step: the last tool call, or the start of the last text. Secret-looking values are masked. */
export function doing(entries: TranscriptEntry[]): string | undefined {
  const e = entries.findLast(isStep);
  if (e?.type === "assistant") return oneLine(maskSecrets(e.text), 160);
  if (e?.type !== "tool_call") return undefined;
  // Masked before it is cut: the start of a key would not look like one.
  const input = maskSecrets(typeof e.input === "string" ? e.input : JSON.stringify(e.input) ?? "");
  return oneLine(`${e.name} ${input === "{}" ? "" : input}`, 160);
}

