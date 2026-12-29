// Limit windows of the subscription logins: the readings in `.kmalu/limits.jsonl` (mode 0600) and the forecast for the
// `limits` report. See docs/daemon.md, "Limits and forecast".
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { BackendKind, LimitReading } from "../backend/types";
import type { LimitRisk, LimitsReport, LimitSubscription, LimitWindow } from "../daemon/protocol";

export const KEEP_LIMIT_DAYS = 35;
/** At most one reading per login in this time. */
export const READ_EVERY_MS = 60_000;
/** The rate comes from the readings of this last time. */
const RATE_MS = 3 * 3_600_000;
/** Two readings closer together than this say nothing: providers round to whole percents. */
const MIN_SPAN_MS = 10 * 60_000;
/** The same window can move its reset time by this much between readings. */
const RESET_SLACK_MS = 10 * 60_000;
/** Used percent can go back by this much without a reset (rounding). */
const DROP_SLACK = 2;
const TIGHT = 85;
const MAX_HISTORY = 200;

/** One line of limits.jsonl. */
export interface LimitLine {
  /** ISO time of the reading. */
  t: string;
  backend: BackendKind;
  provider: string;
  windows: LimitReading[];
}

export interface Login {
  backend: BackendKind;
  provider: string;
}

const loginKey = (l: Login) => `${l.backend}/${l.provider}`;
const round = (n: number) => Math.round(n * 10) / 10;

interface Point extends LimitReading {
  /** Time of the reading in ms. */
  at: number;
}

/** One window: the readings since it began, and a reading that does not fit them and waits for a second one. */
interface Track {
  points: Point[];
  odd?: Point;
}

/** Whether `next` can be a later reading of the window of `prev`. */
function fits(prev: Point, next: Point): boolean {
  // A window that nobody used yet can move its reset time along with the clock.
  if (prev.usedPercent === 0 && next.usedPercent === 0) return true;
  if (next.usedPercent < prev.usedPercent - DROP_SLACK) return false;
  if (!prev.resetsAt || !next.resetsAt) return true;
  return Math.abs(Date.parse(next.resetsAt) - Date.parse(prev.resetsAt)) <= RESET_SLACK_MS;
}

function add(track: Track, p: Point): void {
  const last = track.points.at(-1);
  if (!last || fits(last, p)) {
    track.points.push(p);
    track.odd = undefined;
  } else if (track.odd && fits(track.odd, p)) {
    // The second reading in a row that says so: the window did reset.
    track.points = [track.odd, p];
    track.odd = undefined;
  } else track.odd = p;
}

/** Percent per ms over the last 3 hours of the readings. Undefined: too few readings, or too close together. */
function rate(points: Point[], now: number): number | undefined {
  const recent = points.filter((p) => p.at >= now - RATE_MS);
  const first = recent[0], last = recent.at(-1);
  if (!first || !last || last.at - first.at < MIN_SPAN_MS) return undefined;
  return Math.max(0, last.usedPercent - first.usedPercent) / (last.at - first.at);
}

/** At most MAX_HISTORY points, evenly over the list; the first and the last one stay. */
function thin(points: Point[]): Point[] {
  if (points.length <= MAX_HISTORY) return points;
  const step = (points.length - 1) / (MAX_HISTORY - 1);
  return Array.from({ length: MAX_HISTORY }, (_, i) => points[Math.round(i * step)]!);
}

/** The forecast of one window from its readings (oldest first, at least one). */
export function forecast(points: Point[], now: number): LimitWindow {
  const last = points.at(-1)!;
  const { name, minutes, resetsAt } = last;
  const reset = resetsAt ? Date.parse(resetsAt) : undefined;
  const out: LimitWindow = {
    name, ...(minutes ? { minutes } : {}), usedPercent: round(last.usedPercent), ...(resetsAt ? { resetsAt } : {}),
    readAt: new Date(last.at).toISOString(), risk: "unknown",
    history: thin(points).map((p) => ({ t: new Date(p.at).toISOString(), usedPercent: round(p.usedPercent) })),
  };
  if (reset !== undefined && reset <= now) return out;
  if (reset !== undefined && minutes) out.pacePercent = round(Math.min(100, Math.max(0, 100 - ((reset - now) / (minutes * 60_000)) * 100)));
  const r = rate(points, now);
  if (r !== undefined) out.percentPerHour = round(r * 3_600_000);
  if (last.usedPercent >= 100) return { ...out, risk: "exhausted" };
  if (r === undefined || reset === undefined) return out;
  const projected = round(last.usedPercent + r * (reset - last.at));
  out.projectedPercent = projected;
  const risk: LimitRisk = projected >= 100 ? "over" : projected >= TIGHT ? "tight" : "ok";
  if (risk === "over") out.runsOutAt = new Date(Math.min(reset, Math.max(now, last.at + (100 - last.usedPercent) / r))).toISOString();
  return { ...out, risk };
}

const LABEL: Record<string, string> = { claude: "Claude", codex: "Codex", "opencode-go": "OpenCode Go" };
const NO_READING: Record<BackendKind, string> = {
  claude: "No reading yet. Claude gives one with each turn.",
  codex: "No reading yet. Codex gives one at each health check.",
  opencode: "OpenCode does not say how much of the plan is used.",
};

function isLine(v: unknown): v is LimitLine {
  const l = v as Partial<LimitLine> | null;
  return typeof l === "object" && l !== null && typeof l.t === "string" && Number.isFinite(Date.parse(l.t)) && typeof l.backend === "string"
    && typeof l.provider === "string" && Array.isArray(l.windows)
    && l.windows.every((w) => typeof w?.name === "string" && Number.isFinite(w.usedPercent));
}

export class LimitLog {
  /** Per login, per window name. */
  private logins = new Map<string, Map<string, Track>>();
  private lastAt = new Map<string, number>();

  constructor(private file: string, private now: () => number = Date.now, private log: (line: string) => void = () => {}) {}

  /** At daemon start: replays the readings of the last 35 days and drops the older ones from the file. */
  load(): void {
    this.logins.clear();
    this.lastAt.clear();
    if (!existsSync(this.file)) return;
    const cut = this.now() - KEEP_LIMIT_DAYS * 86_400_000;
    const lines = readFileSync(this.file, "utf8").split("\n").filter(Boolean);
    const kept = lines.filter((text) => {
      try {
        const line: unknown = JSON.parse(text);
        if (!isLine(line)) throw new Error("not a reading");
        if (Date.parse(line.t) < cut) return false;
        this.replay(line);
        return true;
      } catch {
        this.log(`kmalu: skipped a bad line in ${this.file}`);
        return false;
      }
    });
    if (kept.length === lines.length) return;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, kept.map((l) => l + "\n").join(""), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  /** Keeps a reading, unless the login had one less than a minute ago. A file that cannot be written never throws. */
  add(login: Login, windows: LimitReading[] | undefined): void {
    const now = this.now();
    if (!windows?.length || now - (this.lastAt.get(loginKey(login)) ?? -Infinity) < READ_EVERY_MS) return;
    const line: LimitLine = { t: new Date(now).toISOString(), backend: login.backend, provider: login.provider, windows };
    this.replay(line);
    try {
      const fresh = !existsSync(this.file);
      appendFileSync(this.file, JSON.stringify(line) + "\n", { mode: 0o600 });
      if (fresh) chmodSync(this.file, 0o600);
    } catch (e) {
      this.log(`kmalu: limit log: ${(e as Error).message}`);
    }
  }

  private replay(line: LimitLine): void {
    const key = loginKey(line), at = Date.parse(line.t);
    const tracks = this.logins.get(key) ?? new Map<string, Track>();
    this.logins.set(key, tracks);
    this.lastAt.set(key, at);
    for (const w of line.windows) {
      const track = tracks.get(w.name) ?? { points: [] };
      tracks.set(w.name, track);
      add(track, { ...w, at });
    }
  }

  report(logins: Login[]): LimitsReport {
    const now = this.now();
    const subscriptions = logins.map((l): LimitSubscription => {
      const latest = this.lastAt.get(loginKey(l));
      const windows = [...(this.logins.get(loginKey(l))?.values() ?? [])]
        .map((t) => forecast(t.points, now))
        // A window that is over and that the login's newest reading does not have: the provider dropped it.
        .filter((w) => !(w.resetsAt && Date.parse(w.resetsAt) <= now && Date.parse(w.readAt) < latest! && !this.waiting(l, w.name)))
        .sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity) || a.name.localeCompare(b.name));
      return {
        backend: l.backend, provider: l.provider, label: LABEL[l.provider] ?? LABEL[l.backend] ?? l.provider, windows,
        ...(windows.length ? {} : { note: NO_READING[l.backend] }),
      };
    });
    return { subscriptions, generated: new Date(now).toISOString() };
  }

  private waiting(l: Login, name: string): boolean {
    return !!this.logins.get(loginKey(l))?.get(name)?.odd;
  }
}
