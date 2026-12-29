// The worker log: one record per run of a worker or reviewer, in `.kmalu/workers.jsonl` (mode 0600). A run gets a line
// at its start and a new whole line at each change; the last line per key wins. Closed runs are dropped after 30 days.
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { WorkerRecord } from "../daemon/protocol";

/** Days a closed run is kept. An open run never expires. */
export const KEEP_WORKER_DAYS = 30;
export const MAX_BRIEF = 4000;
const MAX_TITLE = 200;

/** One run as saved. The usage totals and the live state are not here: they come from the usage log and the daemon. */
export interface WorkerRun extends Pick<WorkerRecord, "key" | "agent" | "role" | "project" | "child" | "title" | "branch" | "base"
  | "worktree" | "readOnly" | "work" | "queue" | "reviewOf" | "pr" | "started" | "closed" | "outcome"> {
  /** At most MAX_BRIEF characters. */
  brief?: string;
}

export const runKey = (agent: string, started: string) => `${agent}@${started}`;

/** Closed runs that closed before this time are not shown and not kept. */
export const workerCutoff = (now: number) => new Date(now - KEEP_WORKER_DAYS * 86_400_000).toISOString();

/** The first line with text, at most 200 characters. */
export const titleOf = (brief: string) => (brief.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, MAX_TITLE);

function isRun(v: unknown): v is WorkerRun {
  const r = v as Partial<WorkerRun> | null;
  return typeof r === "object" && r !== null && typeof r.key === "string" && typeof r.agent === "string" && typeof r.started === "string"
    && (r.role === "worker" || r.role === "reviewer");
}

export class WorkerLog {
  private runs = new Map<string, WorkerRun>();

  constructor(private file: string, private now: () => number = Date.now, private log: (line: string) => void = () => {}) {}

  /** At daemon start: read the file, drop old closed runs, and write it again when it has lines it does not need. */
  load(): void {
    this.runs.clear();
    if (!existsSync(this.file)) return;
    const lines = readFileSync(this.file, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const v: unknown = JSON.parse(line);
        if (!isRun(v)) throw new Error("not a run");
        this.runs.set(v.key, v);
      } catch {
        this.log(`kmalu: skipped a bad line in ${this.file}`);
      }
    }
    this.expire();
    if (lines.length === this.runs.size) return;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, [...this.runs.values()].map((r) => JSON.stringify(r) + "\n").join(""), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  /** Every run that is open or closed in the last 30 days, oldest line first. */
  all(): WorkerRun[] {
    this.expire();
    return [...this.runs.values()];
  }

  /** The open run of an agent. */
  open(agent: string): WorkerRun | undefined {
    return [...this.runs.values()].find((r) => r.agent === agent && !r.closed);
  }

  /** A run starts. A run that is known already (a daemon restart) stays as it is. */
  start(run: Omit<WorkerRun, "key" | "title"> & { title?: string }): void {
    const key = runKey(run.agent, run.started);
    if (this.runs.has(key)) return;
    this.write({ ...run, key, title: run.title?.slice(0, MAX_TITLE) ?? titleOf(run.brief ?? ""), ...(run.brief ? { brief: run.brief.slice(0, MAX_BRIEF) } : {}) });
  }

  /** Change the open run of an agent. Without one, or without a change, nothing happens. */
  update(agent: string, patch: Partial<Pick<WorkerRun, "pr" | "queue">>): void {
    const run = this.open(agent);
    if (!run) return;
    const next = { ...run, ...patch };
    if (JSON.stringify(next) !== JSON.stringify(run)) this.write(next);
  }

  /** The open run of an agent ends. */
  close(agent: string, end: { outcome: NonNullable<WorkerRun["outcome"]>; closed?: string; pr?: WorkerRun["pr"] }): void {
    const run = this.open(agent);
    if (!run) return;
    this.write({ ...run, ...(end.pr ? { pr: end.pr } : {}), closed: end.closed ?? new Date(this.now()).toISOString(), outcome: end.outcome });
  }

  private expire() {
    const cut = workerCutoff(this.now());
    for (const [key, r] of this.runs) if (r.closed && r.closed < cut) this.runs.delete(key);
  }

  /** A log that cannot be written never stops a task: the run stays in memory. */
  private write(run: WorkerRun) {
    this.runs.set(run.key, run);
    try {
      const fresh = !existsSync(this.file);
      appendFileSync(this.file, JSON.stringify(run) + "\n", { mode: 0o600 });
      if (fresh) chmodSync(this.file, 0o600);
    } catch (e) {
      this.log(`kmalu: worker log: ${(e as Error).message}`);
    }
  }
}
