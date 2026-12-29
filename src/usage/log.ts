// Model usage per turn: one JSON line per finished turn in `.kmalu/usage.jsonl` (mode 0600), and the `usage` report
// for the web page. A line never holds prompt text or tool input.
import { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, openSync, readSync, renameSync, writeFileSync } from "node:fs";
import type { BackendKind, Provider, Role } from "../backend/types";
import type { UsageAgent, UsageAuth, UsageDays, UsageModelTotals, UsageReport, UsageRow } from "../daemon/protocol";
import { lastDays, localDay } from "../metrics/metrics";
import { PRICES_AS_OF, type CostSource } from "./prices";

/** Days of turns the report can show. */
export const KEEP_DAYS = 90;
/** At start, the file is rewritten without old lines once its first line is older than this. */
const PRUNE_AFTER_DAYS = 100;
export const USAGE_DAYS: readonly UsageDays[] = [7, 14, 30, 90];

/** One line of usage.jsonl. `t` comes first: old lines are skipped without parsing them. */
export interface UsageLine {
  /** ISO time of the turn's end. */
  t: string;
  agent: string;
  role: Role;
  /** What the model was used for (UsageRow.work). Absent in lines from an older kmalu. */
  work?: string;
  /** Project key, "" = none. */
  project: string;
  backend: BackendKind;
  provider: Provider;
  /** Roster key. */
  key: string;
  /** Model id as the CLI takes it. */
  model: string;
  auth: UsageAuth;
  /** Token counts: absent when the CLI did not report them. */
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  costUsd?: number;
  costSource: CostSource;
  ms: number;
  stop: "done" | "interrupted" | "error";
}

const PREFIX = '{"t":"';

/** The time of a line, without parsing it. */
const timeOf = (line: string) => (line.startsWith(PREFIX) ? line.slice(PREFIX.length, PREFIX.length + 24) : "");

export function addTurn(parts: Record<string, UsageModelTotals>, key: string, l: UsageLine) {
  const m = parts[key] ??= { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpricedTurns: 0 };
  m.turns++;
  m.input += l.input ?? 0;
  m.output += l.output ?? 0;
  m.cacheRead += l.cacheRead ?? 0;
  m.cacheWrite += l.cacheWrite ?? 0;
  if (l.costUsd !== undefined) m.costUsd += l.costUsd;
  else m.unpricedTurns++;
}

/** What a report covers: local days, or the last 24 hours by hour. */
export type UsageRange = UsageDays | { hours: 24 };

/** The range of a `usage` request, or a text on what is wrong with it. */
export function usageRange(m: { days?: unknown; hours?: unknown }): { range: UsageRange } | { error: string } {
  if (m.hours !== undefined) {
    if (m.hours !== 24) return { error: "hours must be 24" };
    if (m.days !== undefined) return { error: "give days or hours, not both" };
    return { range: { hours: 24 } };
  }
  if (m.days !== undefined && !(USAGE_DAYS as readonly unknown[]).includes(m.days)) return { error: "days must be 7, 14, 30 or 90" };
  return { range: (m.days as UsageDays | undefined) ?? 30 };
}

const HOUR = 3_600_000;

/** The local hour of a time, as YYYY-MM-DDTHH. */
export function localHour(ms: number): string {
  return `${localDay(ms)}T${String(new Date(ms).getHours()).padStart(2, "0")}`;
}

/**
 * The local hours ending with the hour of `ms`, oldest first, and when the first one starts. The steps are real hours:
 * when the clock goes forward the missing hour is not there, and when it goes back the two equal hours are one key.
 */
export function lastHours(ms: number, count: number): { hours: string[]; from: number } {
  const d = new Date(ms);
  const start = ms - (d.getMinutes() * 60_000 + d.getSeconds() * 1000 + d.getMilliseconds());
  const from = start - (count - 1) * HOUR;
  return { hours: [...new Set(Array.from({ length: count }, (_, i) => localHour(from + i * HOUR)))], from };
}

/** Adds up the turns of the range (today or the current hour included) for the web page. */
export function buildReport(lines: Iterable<UsageLine>, by: UsageRange, now: number): UsageReport {
  const hourly = typeof by === "object" ? lastHours(now, by.hours) : undefined;
  const range = hourly?.hours ?? lastDays(now, by as UsageDays);
  const bucket = hourly ? localHour : localDay;
  const inRange = new Set(range);
  const rows = new Map<string, UsageRow>();
  const agents = new Map<string, UsageAgent>();
  const workers = new Map<string, Set<string>>(range.map((d) => [d, new Set()]));
  let builtin = false;
  for (const l of lines) {
    const ms = Date.parse(l.t);
    if (!Number.isFinite(ms)) continue;
    // The real start too: when the clock goes back, an hour before the range can have the name of its first hour.
    if (hourly && ms < hourly.from) continue;
    const day = bucket(ms);
    if (!inRange.has(day)) continue;
    const priced = l.costUsd !== undefined;
    if (l.costSource === "builtin") builtin = true;
    const work = l.work ?? "";
    const key = [day, l.model, l.provider, l.backend, l.role, work, l.project, l.auth].join("\0");
    let row = rows.get(key);
    if (!row) {
      row = { day, model: l.model, provider: l.provider, backend: l.backend, role: l.role, work, project: l.project, auth: l.auth,
        turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, unpricedTurns: 0, cliCostTurns: 0, ms: 0 };
      rows.set(key, row);
    }
    row.turns++;
    row.input += l.input ?? 0;
    row.output += l.output ?? 0;
    row.cacheRead += l.cacheRead ?? 0;
    row.cacheWrite += l.cacheWrite ?? 0;
    row.reasoning += l.reasoning ?? 0;
    row.ms += l.ms;
    if (!priced) row.unpricedTurns++;
    else {
      row.costUsd += l.costUsd!;
      if (l.costSource === "cli") row.cliCostTurns++;
    }
    if (l.role === "worker") workers.get(day)!.add(l.agent);
    const akey = l.agent + "\0" + l.project;
    let a = agents.get(akey);
    if (!a) {
      a = { agent: l.agent, role: l.role, project: l.project, work: "", models: [], byModel: {}, byDay: {}, turns: 0, input: 0, output: 0, cacheRead: 0,
        cacheWrite: 0, costUsd: 0, unpricedTurns: 0, first: l.t, last: l.t };
      agents.set(akey, a);
    }
    a.turns++;
    a.input += l.input ?? 0;
    a.output += l.output ?? 0;
    a.cacheRead += l.cacheRead ?? 0;
    a.cacheWrite += l.cacheWrite ?? 0;
    if (priced) a.costUsd += l.costUsd!;
    else a.unpricedTurns++;
    if (l.t < a.first) a.first = l.t;
    if (l.t > a.last) a.last = l.t;
    if (work !== "summary" && (work || !a.work) && l.t >= a.last) a.work = work;
    addTurn(a.byModel, l.model, l);
    addTurn(a.byDay, day, l);
  }
  return {
    unit: hourly ? "hour" : "day",
    days: range,
    rows: [...rows.values()].sort((a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model)),
    workersPerDay: Object.fromEntries([...workers].map(([d, s]) => [d, s.size])),
    agents: [...agents.values()]
      .sort((a, b) => b.last.localeCompare(a.last))
      .map((a) => ({ ...a, models: Object.entries(a.byModel).sort((x, y) => y[1].turns - x[1].turns).map(([m]) => m) })),
    ...(builtin ? { pricesAsOf: PRICES_AS_OF } : {}),
    generated: new Date(now).toISOString(),
  };
}

/**
 * The usage log. Writes append one line. Reads keep the turns of the last KEEP_DAYS days in memory and read only the
 * bytes added since the last read, so a report stays fast with a big file.
 */
export class UsageLog {
  private turns: UsageLine[] = [];
  private offset = 0;

  constructor(private file: string, private now: () => number = Date.now, private log: (line: string) => void = () => {}) {}

  /** Start of the oldest day kept, as an ISO time. */
  private cutoff(days = KEEP_DAYS): string {
    const first = lastDays(this.now(), days)[0]!;
    const [y, m, d] = first.split("-").map(Number);
    return new Date(y!, m! - 1, d!).toISOString();
  }

  /** At daemon start: drop lines older than KEEP_DAYS once the file has lines older than PRUNE_AFTER_DAYS. */
  prune(): void {
    if (!existsSync(this.file)) return;
    const text = this.readAll();
    const first = timeOf(text);
    if (!first || first >= this.cutoff(PRUNE_AFTER_DAYS)) return;
    const cut = this.cutoff();
    const kept = text.split("\n").filter((l) => l && timeOf(l) >= cut);
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, kept.map((l) => l + "\n").join(""), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    this.turns = [];
    this.offset = 0;
  }

  append(line: UsageLine): void {
    // `t` first: see timeOf.
    const { t, ...rest } = line;
    const fresh = !existsSync(this.file);
    appendFileSync(this.file, JSON.stringify({ t, ...rest }) + "\n", { mode: 0o600 });
    if (fresh) chmodSync(this.file, 0o600);
  }

  report(range: UsageRange = 30): UsageReport {
    return buildReport(this.lines(), range, this.now());
  }

  /** The turns kept (the last KEEP_DAYS days), in the order of the file. */
  lines(): readonly UsageLine[] {
    this.refresh();
    return this.turns;
  }

  private readAll(): string {
    const fd = openSync(this.file, "r");
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const n = readSync(fd, buf, read, size - read, read);
        if (n <= 0) break;
        read += n;
      }
      return buf.subarray(0, read).toString("utf8");
    } finally {
      closeSync(fd);
    }
  }

  /** Reads the complete lines added since the last read. */
  private refresh(): void {
    if (!existsSync(this.file)) {
      this.turns = [];
      this.offset = 0;
      return;
    }
    const fd = openSync(this.file, "r");
    let chunk: Buffer;
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) {
        this.turns = [];
        this.offset = 0;
      }
      chunk = Buffer.alloc(size - this.offset);
      let read = 0;
      while (read < chunk.length) {
        const n = readSync(fd, chunk, read, chunk.length - read, this.offset + read);
        if (n <= 0) break;
        read += n;
      }
      chunk = chunk.subarray(0, read);
    } finally {
      closeSync(fd);
    }
    // A line still being written stays for the next read.
    const end = chunk.lastIndexOf(0x0a);
    if (end < 0) return;
    this.offset += end + 1;
    const cut = this.cutoff();
    if (this.turns.length && this.turns[0]!.t < cut) this.turns = this.turns.filter((l) => l.t >= cut);
    for (const text of chunk.subarray(0, end).toString("utf8").split("\n")) {
      if (!text || timeOf(text) < cut) continue;
      try {
        this.turns.push(JSON.parse(text) as UsageLine);
      } catch {
        this.log(`kmalu: skipped a bad line in ${this.file}`);
      }
    }
  }
}
