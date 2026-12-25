// The work queue: what is queued, next, being worked, in review and done. The orchestrator and the user fill it; the
// daemon links an item to a task (task_start `queue`) and moves it when the task closes. Saved in `.kmalu/queue.json`.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { QueueItem, QueueSource, QueueState } from "../daemon/protocol";

export const QUEUE_STATES: readonly QueueState[] = ["working", "review", "next", "queued", "done", "dropped"];
/** States a user or the orchestrator may set with a move. `working` comes only from task_start. */
export const MOVE_STATES: readonly QueueState[] = ["queued", "next", "review", "done", "dropped"];
const SOURCE_KINDS = ["issue", "pr", "plan", "asked"] as const;
export const MAX_TITLE = 200;
/** done and dropped items older than this are removed. */
export const KEEP_MS = 30 * 24 * 3_600_000;

/** A wrong request: the text goes back to the caller as it is. */
export class QueueError extends Error {}

export interface QueueAdd {
  project: string;
  title: string;
  source?: QueueSource;
  state?: "queued" | "next";
}

interface QueueFile {
  v: 1;
  /** The number of the next id: ids are never reused, also after pruning. */
  next: number;
  items: QueueItem[];
}

export interface QueueOptions {
  /** The queue file (`.kmalu/queue.json`). */
  file: string;
  /** The project keys of kmalu.toml. */
  projects: () => string[];
  /** Called after every change, with all items (sorted). */
  onChange?: (items: QueueItem[]) => void;
  /** Called after a change for each item that was started (task_start) or became done. For the daily metrics. */
  onEvent?: (kind: "started" | "done", item: QueueItem) => void;
  now?: () => number;
}

export class WorkQueue {
  private items: QueueItem[] = [];
  private next = 1;
  private events: ["started" | "done", QueueItem][] = [];
  private now: () => number;

  constructor(private o: QueueOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Read the file. A missing file is an empty queue. Old done and dropped items go. */
  load() {
    let raw: Partial<QueueFile>;
    try {
      raw = JSON.parse(readFileSync(this.o.file, "utf8")) as Partial<QueueFile>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(`cannot read ${this.o.file}: ${(e as Error).message}`);
    }
    this.items = Array.isArray(raw.items) ? raw.items.filter((i) => i && typeof i.id === "string" && QUEUE_STATES.includes(i.state)) : [];
    const highest = Math.max(0, ...this.items.map((i) => Number(/^q(\d+)$/.exec(i.id)?.[1] ?? 0)));
    this.next = Math.max(typeof raw.next === "number" ? raw.next : 1, highest + 1);
    if (this.prune()) this.save();
  }

  /** All items: by state (working, review, next, queued, done, dropped), then order. Copies. */
  list(filter: { state?: QueueState; project?: string } = {}): QueueItem[] {
    return sorted(this.items)
      .filter((i) => (!filter.state || i.state === filter.state) && (filter.project === undefined || i.project === filter.project))
      .map((i) => structuredClone(i));
  }

  get(id: string): QueueItem | undefined {
    const i = this.items.find((x) => x.id === id);
    return i && structuredClone(i);
  }

  add(a: QueueAdd, addedBy: QueueItem["addedBy"]): QueueItem {
    const project = typeof a.project === "string" ? a.project.trim() : "";
    if (project && !this.o.projects().includes(project)) {
      throw new QueueError(`unknown project "${project}". Projects: ${this.o.projects().join(", ") || "(none)"}, or "" for no project`);
    }
    const title = oneLine(a.title);
    if (!title) throw new QueueError("title is empty");
    const state = a.state ?? "queued";
    if (state !== "queued" && state !== "next") throw new QueueError(`a new item is "queued" or "next", not "${String(state)}"`);
    const source = checkSource(a.source ?? { kind: "asked" });
    if (source.url) {
      const same = this.items.find((i) => i.source.url === source.url && i.state !== "done" && i.state !== "dropped");
      if (same) throw new QueueError(`already in the queue as ${same.id}`);
    }
    const item: QueueItem = {
      id: `q${this.next++}`,
      project,
      title,
      source,
      state,
      order: this.endOf(state),
      addedBy,
      added: this.iso(),
    };
    this.items.push(item);
    this.changed();
    return structuredClone(item);
  }

  /** Change the state and/or the place. `before`: just before that item, in the same state; absent: at the end. */
  move(id: string, to: { state?: QueueState; before?: string }): QueueItem {
    const item = this.find(id);
    const state = to.state ?? item.state;
    if (to.state !== undefined && !QUEUE_STATES.includes(to.state)) throw new QueueError(`unknown state "${String(to.state)}"`);
    if (to.state === "working" && item.state !== "working") throw new QueueError("only task_start (with queue) makes an item working");
    if (to.before !== undefined) {
      if (to.before === id) throw new QueueError(`${id} cannot go before itself`);
      const before = this.find(to.before);
      if (before.state !== state) throw new QueueError(`${before.id} is ${before.state}, not ${state}: before must name an item in the same state`);
    }
    this.setState(item, state);
    const rest = sorted(this.items.filter((i) => i.state === state && i !== item));
    const at = to.before === undefined ? rest.length : rest.findIndex((i) => i.id === to.before);
    rest.splice(at, 0, item);
    rest.forEach((i, n) => (i.order = n + 1));
    this.changed();
    return structuredClone(item);
  }

  /** Before task_start: a text when the item cannot be started, else null. */
  checkStart(id: string): string | null {
    const item = this.items.find((i) => i.id === id);
    if (!item) return `unknown queue item ${id}`;
    if (item.state === "working") return `queue item ${id} is working already (task ${item.task ?? "?"})`;
    return null;
  }

  /** task_start with `queue`: the item becomes working, linked to the task. */
  start(id: string, task: string, agent: string) {
    const item = this.find(id);
    this.setState(item, "working");
    item.order = this.endOf("working");
    item.task = task;
    item.agent = agent;
    item.started = this.iso();
    delete item.pr;
    this.events.push(["started", item]);
    this.changed();
  }

  /** The item a task works on: working, or put back to next by a failure. */
  forTask(task: string): QueueItem | undefined {
    const i = this.items.find((x) => x.task === task && (x.state === "working" || x.state === "next"));
    return i && structuredClone(i);
  }

  /** The task's PR is known (ship, or found at close). */
  setPr(task: string, pr: NonNullable<QueueItem["pr"]>) {
    const item = this.items.find((x) => x.task === task && (x.state === "working" || x.state === "next" || x.state === "review"));
    if (!item || (item.pr?.url === pr.url)) return;
    item.pr = pr;
    this.changed();
  }

  /**
   * The task closed. With a PR the item goes to review; finished without one, to done; else (cancelled) back to next.
   * Returns the new state, or undefined when no item was linked.
   */
  taskClosed(task: string, r: { pr?: NonNullable<QueueItem["pr"]>; finished: boolean }): QueueState | undefined {
    const item = this.items.find((x) => x.task === task && (x.state === "working" || x.state === "next"));
    if (!item) return undefined;
    if (r.pr) item.pr = r.pr;
    const state: QueueState = item.pr ? "review" : r.finished ? "done" : "next";
    if (state === "next") {
      // Cancelled: the item waits for a new task. The link goes, so a later task with the same id does not move it.
      delete item.task;
      delete item.agent;
      delete item.started;
    }
    this.place(item, state);
    return state;
  }

  /** The task's worker failed (no model left): the item goes back to next, still linked. */
  taskFailed(task: string) {
    const item = this.items.find((x) => x.task === task && x.state === "working");
    if (item) this.place(item, "next");
  }

  /** The failed worker runs again: its item is working again. */
  taskResumed(task: string) {
    const item = this.items.find((x) => x.task === task && x.state === "next");
    if (item) this.place(item, "working");
  }

  /** Remove done and dropped items older than 30 days. True when some went. */
  prune(): boolean {
    const cut = this.now() - KEEP_MS;
    const before = this.items.length;
    this.items = this.items.filter((i) => !((i.state === "done" || i.state === "dropped") && Date.parse(i.done ?? i.added) < cut));
    return this.items.length !== before;
  }

  save() {
    const data: QueueFile = { v: 1, next: this.next, items: sorted(this.items) };
    const tmp = `${this.o.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.o.file);
  }

  // ---- inside -------------------------------------------------------------------------------------------------------

  private find(id: string): QueueItem {
    const item = this.items.find((i) => i.id === id);
    if (!item) throw new QueueError(`unknown queue item ${id}`);
    return item;
  }

  private place(item: QueueItem, state: QueueState) {
    if (item.state !== state) {
      this.setState(item, state);
      item.order = this.endOf(state, item);
    }
    this.changed();
  }

  private setState(item: QueueItem, state: QueueState) {
    if (item.state === state) return;
    item.state = state;
    if (state === "done") this.events.push(["done", item]);
    if (state === "done" || state === "dropped") item.done = this.iso();
    else delete item.done;
  }

  private endOf(state: QueueState, except?: QueueItem) {
    return Math.max(0, ...this.items.filter((i) => i.state === state && i !== except).map((i) => i.order)) + 1;
  }

  private iso() {
    return new Date(this.now()).toISOString();
  }

  private changed() {
    this.prune();
    this.save();
    this.o.onChange?.(this.list());
    for (const [kind, item] of this.events.splice(0)) this.o.onEvent?.(kind, structuredClone(item));
  }
}

function sorted(items: QueueItem[]): QueueItem[] {
  return [...items].sort((a, b) => QUEUE_STATES.indexOf(a.state) - QUEUE_STATES.indexOf(b.state) || a.order - b.order || idNum(a) - idNum(b));
}

const idNum = (i: QueueItem) => Number(i.id.slice(1)) || 0;

/** One line: whitespace runs become one space; cut at 200 chars. */
export function oneLine(s: unknown): string {
  const t = typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
  return t.length > MAX_TITLE ? `${t.slice(0, MAX_TITLE - 1)}…` : t;
}

/** A clean copy of a source, or a QueueError. */
export function checkSource(s: unknown): QueueSource {
  if (!s || typeof s !== "object") throw new QueueError("source must be an object");
  const r = s as Record<string, unknown>;
  if (!SOURCE_KINDS.includes(r.kind as QueueSource["kind"])) throw new QueueError(`source.kind must be one of ${SOURCE_KINDS.join(", ")}`);
  const out: QueueSource = { kind: r.kind as QueueSource["kind"] };
  if (r.url !== undefined) {
    if (typeof r.url !== "string" || !/^https?:\/\/\S+$/.test(r.url) || r.url.length > 500) throw new QueueError("source.url must be an http(s) URL");
    out.url = r.url;
  }
  if (r.repo !== undefined) {
    if (typeof r.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(r.repo)) throw new QueueError('source.repo must be "owner/name"');
    out.repo = r.repo;
  }
  if (r.number !== undefined) {
    if (typeof r.number !== "number" || !Number.isInteger(r.number) || r.number < 1) throw new QueueError("source.number must be a whole number above 0");
    out.number = r.number;
  }
  if (r.file !== undefined) {
    if (typeof r.file !== "string" || !r.file || r.file.startsWith("/") || r.file.split(/[\\/]/).includes("..")) {
      throw new QueueError("source.file must be a path inside the workspace");
    }
    out.file = r.file;
  }
  return out;
}

/** A GitHub PR from its URL (`https://<host>/<owner>/<name>/pull/<n>`), or undefined. */
export function prFromUrl(url: string): QueueItem["pr"] | undefined {
  const m = /^(https?:\/\/[^/\s]+\/([\w.-]+\/[\w.-]+)\/pull\/(\d+))\b/.exec(url.trim());
  return m ? { repo: m[2]!, number: Number(m[3]), url: m[1]! } : undefined;
}

/** "q3 Fix login (demo)". */
export function itemLabel(i: QueueItem, max = 60): string {
  const title = i.title.length > max ? `${i.title.slice(0, max - 1)}…` : i.title;
  return `${i.id} ${title}${i.project ? ` (${i.project})` : ""}`;
}

/** The first items in next, then queued: "Next: q3 Fix login (demo) · q5 Add page". Null when both are empty. */
export function nextLine(items: QueueItem[], count = 3, max = 60): string | null {
  const order = (s: QueueState) => items.filter((i) => i.state === s).sort((a, b) => a.order - b.order);
  const all = [...order("next"), ...order("queued")];
  if (!all.length) return null;
  const more = all.length > count ? ` · +${all.length - count} more` : "";
  return `Next: ${all.slice(0, count).map((i) => itemLabel(i, max)).join(" · ")}${more}`;
}

/** The source in short: "acme/app#12", "plan plans/x.md", "asked". */
export function sourceLabel(s: QueueSource): string {
  if ((s.kind === "issue" || s.kind === "pr") && s.repo && s.number) return `${s.kind === "pr" ? "PR " : ""}${s.repo}#${s.number}`;
  if (s.kind === "plan" && s.file) return `plan ${s.file}`;
  return s.url ?? s.kind;
}

/** A short text table for queue_list. */
export function queueTable(items: QueueItem[], hidden = ""): string {
  if (!items.length) return `the queue is empty${hidden ? ` (${hidden})` : ""}`;
  const rows = items.map((i) => [
    i.id,
    i.state,
    i.project || "-",
    i.title.length > 70 ? `${i.title.slice(0, 69)}…` : i.title,
    sourceLabel(i.source),
    [i.task ? `task ${i.task}` : "", i.pr ? `PR ${i.pr.repo}#${i.pr.number}` : ""].filter(Boolean).join(", ") || "-",
  ]);
  const head = ["id", "state", "project", "title", "source", "task"];
  const width = head.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c]!.length)));
  const line = (r: string[]) => r.map((v, c) => (c === r.length - 1 ? v : v.padEnd(width[c]!))).join("  ");
  return [line(head), ...rows.map(line), ...(hidden ? [`(${hidden})`] : [])].join("\n");
}
