// The task list that a worker keeps in its own tool, read from its transcript. See docs/daemon.md, "Worker task lists".
//   TodoWrite (Claude): each call has the whole list.
//   TaskCreate / TaskUpdate (Claude): one task per call; the id of a new task is in the tool's result.
//   update_plan (Codex): each call has the whole plan.
import type { TranscriptEntry, WorkerTasks } from "../daemon/protocol";
import { maskSecrets } from "../session/redact";
import type { SessionStore } from "../session/store";
import { oneLine } from "../view/model";

type State = WorkerTasks["items"][number]["state"];
type Item = WorkerTasks["items"][number];

const STATES: Record<string, State> = { pending: "todo", in_progress: "doing", inProgress: "doing", completed: "done" };
const MAX_TEXT = 200;

/** A line that can change a list. Text inside a string has its quotes escaped, so only a real call matches. */
const CALL = /"name":"(?:TodoWrite|TaskCreate|TaskUpdate|update_plan)"/;
const RESULT = '"type":"tool_result"';
const CREATED = /^Task #(\S+) created successfully/;

const item = (text: unknown, status: unknown): Item | undefined =>
  typeof text === "string" && text.trim() ? { text: oneLine(maskSecrets(text), MAX_TEXT), state: STATES[status as string] ?? "todo" } : undefined;

/** Follows the list through the entries of one run, oldest first. */
export class TaskList {
  private items = new Map<string, Item>();
  /** TaskCreate calls without a result yet: call id -> the task. */
  private created = new Map<string, Item>();
  /** The items came from TaskCreate, not from a call with a whole list. */
  private single = false;
  private at = "";

  /** Whether the entry on this transcript line can matter. Cheap: no JSON is parsed. */
  wants(line: string): boolean {
    return CALL.test(line) || (this.created.size > 0 && line.includes(RESULT));
  }

  add(e: TranscriptEntry): void {
    if (e.type === "tool_result") {
      const task = this.created.get(e.id);
      if (!task) return;
      this.created.delete(e.id);
      const id = e.isError ? undefined : CREATED.exec(e.output)?.[1];
      if (!id) return;
      // Ids only grow in a session. An id that comes back is a new session with a new list.
      if (!this.single || this.items.has(id)) this.items.clear();
      this.single = true;
      this.items.set(id, task);
      this.at = e.ts;
      return;
    }
    if (e.type !== "tool_call" || typeof e.input !== "object" || e.input === null) return;
    const input = e.input as Record<string, unknown>;
    if (e.name === "TodoWrite") this.replace(input.todos, "content", e.ts);
    else if (e.name === "update_plan") this.replace(input.plan, "step", e.ts);
    else if (e.name === "TaskCreate") {
      const task = item(input.subject, "pending");
      if (task) this.created.set(e.id, task);
    } else if (e.name === "TaskUpdate" && this.single) this.change(input, e.ts);
  }

  private replace(list: unknown, text: "content" | "step", ts: string): void {
    if (!Array.isArray(list)) return;
    const items = list.flatMap((x) => item(x?.[text], x?.status) ?? []);
    this.items = new Map(items.map((x, i) => [String(i), x]));
    this.single = false;
    this.at = ts;
  }

  private change(input: Record<string, unknown>, ts: string): void {
    const id = String(input.taskId), old = this.items.get(id);
    if (!old) return;
    if (input.status === "deleted") this.items.delete(id);
    else this.items.set(id, { text: item(input.subject, "")?.text ?? old.text, state: STATES[input.status as string] ?? old.state });
    this.at = ts;
  }

  /** Undefined: the run has no list. */
  get(): WorkerTasks | undefined {
    if (!this.items.size) return undefined;
    const items = [...this.items.values()];
    return { items, done: items.filter((i) => i.state === "done").length, total: items.length, at: this.at };
  }
}

/** The last list in the entries of a run. */
export function taskList(entries: TranscriptEntry[]): WorkerTasks | undefined {
  const list = new TaskList();
  for (const e of entries) list.add(e);
  return list.get();
}

/**
 * The lists of the open runs. The first read of a run goes through its whole file (a list can begin at its start);
 * later reads take only the bytes added since.
 */
export class TaskReader {
  private runs = new Map<string, { list: TaskList; offset: number }>();

  read(run: { key: string; started: string }, store: SessionStore): WorkerTasks | undefined {
    let r = this.runs.get(run.key);
    if (!r) this.runs.set(run.key, r = { list: new TaskList(), offset: 0 });
    const list = r.list;
    r.offset = store.readLines(r.offset, (line) => {
      if (!list.wants(line)) return;
      try {
        const e = JSON.parse(line) as TranscriptEntry;
        // The file holds every run of the agent id.
        if (e.ts >= run.started) list.add(e);
      } catch {
        // Not a whole entry: skip it, as every reader of the file does.
      }
    });
    return list.get();
  }

  /** Forgets the runs that are not open any more. */
  keep(keys: Set<string>): void {
    for (const key of this.runs.keys()) if (!keys.has(key)) this.runs.delete(key);
  }
}
