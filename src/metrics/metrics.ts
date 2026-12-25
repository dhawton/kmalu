// Daily metrics and the demand score. The daemon gives the live state (intake, queue, open questions) and the events
// (an item started, done or merged; a question asked or answered). One line per day goes to `.kmalu/metrics.jsonl`;
// the web page gets `metrics` pushes (at most one every 10 s) and the orchestrator the `demand` tool.
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { DemandParts, DemandRow, IntakeItem, Metrics, ProjectStats, QueueItem } from "../daemon/protocol";

/** Days of history in a demand row and in the 14-day stats. */
export const HISTORY_DAYS = 14;
/** Day lines kept in the file. */
export const KEEP_DAYS = 90;
/** Least time between two `metrics` pushes. */
export const PUSH_MS = 10_000;

export type DayCount = "started" | "done" | "merged" | "questionsAsked";

/** One project on one day: the last snapshot of the day and the day's counts. */
export interface DayProject {
  score: number;
  parts: DemandParts;
  openIssues: number;
  openPrs: number;
  started: number;
  done: number;
  merged: number;
  questionsAsked: number;
  questionWaitMs: number[];
}

/** One line of metrics.jsonl. */
export interface DayLine {
  /** Local day, YYYY-MM-DD. */
  day: string;
  projects: Record<string, DayProject>;
}

/** The live state the score comes from. */
export interface DemandInput {
  /** Project keys in kmalu.toml order. */
  projects: string[];
  intake: IntakeItem[];
  queue: QueueItem[];
  /** The project of each open question's asking agent ("" for the orchestrator). */
  questions: { project: string }[];
}

const zeroParts = (): DemandParts => ({ incoming: 0, prs: 0, queued: 0, questions: 0, assigned: 0 });
const zeroDay = (): DayProject => ({ score: 0, parts: zeroParts(), openIssues: 0, openPrs: 0, started: 0, done: 0, merged: 0, questionsAsked: 0, questionWaitMs: [] });
const sum = (p: DemandParts) => p.incoming + p.prs + p.queued + p.questions + p.assigned;

/** A PR needs action: the viewer is asked or may lgtm, CI fails, or changes were requested. */
export function prNeedsAction(i: IntakeItem): boolean {
  return i.kind === "pr" && (!!i.needsMe || i.ci === "failing" || i.review === "changes_requested");
}

/** The demand parts of every project key, and of "" (Other). A key outside `projects` counts as "". */
export function demandParts(input: DemandInput): Map<string, DemandParts> {
  const out = new Map<string, DemandParts>([...input.projects, ""].map((p) => [p, zeroParts()]));
  const of = (project: string) => out.get(project) ?? out.get("")!;
  const queued = new Set(input.queue.filter((q) => q.state !== "done" && q.state !== "dropped" && q.source.url).map((q) => q.source.url));
  for (const i of input.intake) {
    const p = of(i.project);
    if (i.kind === "issue" && !queued.has(i.url)) p.incoming++;
    if (prNeedsAction(i)) p.prs++;
    if (i.assignedToMe) p.assigned++;
  }
  for (const q of input.queue) if (q.state === "queued" || q.state === "next") of(q.project).queued++;
  for (const q of input.questions) of(q.project).questions++;
  return out;
}

/** The local day of a time, YYYY-MM-DD. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The local days ending with the day of `ms`, oldest first. */
export function lastDays(ms: number, count: number): string[] {
  const d = new Date(ms);
  return Array.from({ length: count }, (_, i) => localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - (count - 1 - i), 12).getTime()));
}

export function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
}

export interface MetricsOptions {
  /** `.kmalu/metrics.jsonl` */
  file: string;
  /** The live state. Read on each change. */
  input: () => DemandInput;
  /** Sends the metrics to every view. Called at most once every PUSH_MS. */
  push?: (m: Metrics) => void;
  now?: () => number;
  /** Runs `fn` after `ms`; returns a cancel. Default: setTimeout. */
  later?: (fn: () => void, ms: number) => () => void;
  log?: (line: string) => void;
}

export class MetricsTracker {
  private lines: DayLine[] = [];
  private now: () => number;
  private later: NonNullable<MetricsOptions["later"]>;
  private current?: Metrics;
  private lastPush = -Infinity;
  private pending?: () => void;
  private stopped = false;

  constructor(private o: MetricsOptions) {
    this.now = o.now ?? Date.now;
    this.later = o.later ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  }

  /** Read the file. A missing or broken line is skipped. Days older than 90 go. */
  load() {
    let text: string;
    try {
      text = readFileSync(this.o.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.o.log?.(`kmalu metrics: cannot read ${this.o.file}: ${(e as Error).message}`);
      return;
    }
    const byDay = new Map<string, DayLine>();
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      try {
        const l = JSON.parse(raw) as DayLine;
        if (typeof l?.day === "string" && /^\d{4}-\d\d-\d\d$/.test(l.day) && l.projects && typeof l.projects === "object") {
          byDay.set(l.day, { day: l.day, projects: Object.fromEntries(Object.entries(l.projects).map(([k, v]) => [k, { ...zeroDay(), ...v }])) });
        }
      } catch {
        // a broken line is skipped
      }
    }
    this.lines = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
    this.prune();
  }

  /** The day lines (copies), oldest first. */
  days(): DayLine[] {
    return structuredClone(this.lines);
  }

  /** The metrics now. Computed on first use. */
  metrics(): Metrics {
    if (!this.current) this.changed();
    return this.current!;
  }

  /** Count an event for today. */
  count(project: string, kind: DayCount, n = 1) {
    this.todayProject(project)[kind] += n;
    this.save();
    this.changed();
  }

  /** A question was answered after `ms`. */
  questionAnswered(project: string, ms: number) {
    this.todayProject(project).questionWaitMs.push(Math.max(0, Math.round(ms)));
    this.save();
    this.changed();
  }

  /**
   * The live state may have changed: recompute, write today's line when it changed (also on a new day), and push when
   * the metrics changed.
   */
  changed() {
    if (this.stopped) return;
    const input = this.o.input();
    const parts = demandParts(input);
    const keys = [...input.projects, ...(sum(parts.get("")!) ? [""] : [])];
    const today = this.today();
    const before = JSON.stringify(today);
    for (const [project, p] of parts) {
      const open = (kind: IntakeItem["kind"]) => input.intake.filter((i) => i.kind === kind && (input.projects.includes(i.project) ? i.project : "") === project).length;
      const snap = { score: sum(p), parts: p, openIssues: open("issue"), openPrs: open("pr") };
      const has = today.projects[project];
      if (!has && !keys.includes(project) && !snap.openIssues && !snap.openPrs) continue;
      Object.assign((today.projects[project] ??= zeroDay()), snap);
    }
    if (JSON.stringify(today) !== before) this.save();

    const days = lastDays(this.now(), HISTORY_DAYS);
    const demand: DemandRow[] = keys.map((project) => {
      const p = parts.get(project)!;
      const score = sum(p);
      return { project, score, parts: p, history: [...days.slice(0, -1).map((d) => this.scoreOn(project, d)), score] };
    });
    const projects: ProjectStats[] = [];
    for (const project of [...input.projects, ""]) {
      const lines = this.lines.filter((l) => days.includes(l.day)).map((l) => l.projects[project]).filter((x): x is DayProject => !!x);
      const total = (k: "started" | "done" | "merged") => lines.reduce((n, x) => n + x[k], 0);
      const wait = median(lines.flatMap((x) => x.questionWaitMs));
      const t = today.projects[project];
      const s: ProjectStats = {
        project,
        openIssues: t?.openIssues ?? 0,
        openPrs: t?.openPrs ?? 0,
        started14: total("started"),
        done14: total("done"),
        merged14: total("merged"),
        ...(wait !== undefined ? { questionWaitMs14: wait } : {}),
      };
      if (project === "" && !s.openIssues && !s.openPrs && !s.started14 && !s.done14 && !s.merged14 && wait === undefined) continue;
      projects.push(s);
    }
    const same = this.current && JSON.stringify([this.current.demand, this.current.projects]) === JSON.stringify([demand, projects]);
    if (same) return;
    this.current = { demand, projects, updated: new Date(this.now()).toISOString() };
    this.schedulePush();
  }

  stop() {
    this.stopped = true;
    this.pending?.();
    this.pending = undefined;
  }

  // ---- inside -------------------------------------------------------------------------------------------------------

  /** The score of a project on a day: its line, else the last line before it, else 0. */
  private scoreOn(project: string, day: string): number {
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const l = this.lines[i]!;
      if (l.day <= day) return l.projects[project]?.score ?? 0;
    }
    return 0;
  }

  private today(): DayLine {
    const day = localDay(this.now());
    let l = this.lines.find((x) => x.day === day);
    if (!l) {
      l = { day, projects: {} };
      this.lines.push(l);
      this.lines.sort((a, b) => a.day.localeCompare(b.day));
      this.prune();
    }
    return l;
  }

  private todayProject(project: string): DayProject {
    return (this.today().projects[project] ??= zeroDay());
  }

  private prune() {
    const cut = lastDays(this.now(), KEEP_DAYS)[0]!;
    this.lines = this.lines.filter((l) => l.day >= cut);
  }

  private save() {
    const tmp = `${this.o.file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, this.lines.map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.o.file);
    } catch (e) {
      this.o.log?.(`kmalu metrics: could not save ${this.o.file}: ${(e as Error).message}`);
    }
  }

  private schedulePush() {
    if (!this.o.push || this.pending) return;
    const wait = this.lastPush + PUSH_MS - this.now();
    if (wait <= 0) return this.sendPush();
    let cancel: (() => void) | undefined;
    this.pending = () => cancel?.();
    cancel = this.later(() => {
      this.pending = undefined;
      if (!this.stopped) this.sendPush();
    }, wait);
  }

  private sendPush() {
    this.lastPush = this.now();
    this.o.push!(this.current!);
  }
}

/** The `demand` tool text: one row per project with score, parts and the change over 14 days. */
export function demandTable(rows: DemandRow[]): string {
  if (!rows.length) return "No projects: kmalu.toml has no [projects].";
  const sign = (n: number) => (n > 0 ? `+${n}` : String(n));
  const head = ["project", "score", "incoming", "prs", "queued", "questions", "assigned", "14 days"];
  const body = rows.map((r) => [
    r.project || "Other",
    String(r.score),
    String(r.parts.incoming),
    String(r.parts.prs),
    String(r.parts.queued),
    String(r.parts.questions),
    String(r.parts.assigned),
    sign(r.score - (r.history[0] ?? 0)),
  ]);
  const width = head.map((h, c) => Math.max(h.length, ...body.map((r) => r[c]!.length)));
  const line = (r: string[]) => r.map((v, c) => (c === r.length - 1 ? v : v.padEnd(width[c]!))).join("  ");
  return [
    line(head),
    ...body.map(line),
    "score = incoming (issues not in the queue) + prs (need action) + queued (queued or next) + questions (open) + assigned (to you). 14 days: score now minus 13 days ago.",
  ].join("\n");
}
