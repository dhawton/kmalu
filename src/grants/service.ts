import { dirname } from "node:path";
import type { LogEntry } from "../bus";
import type { AgentRunner } from "../daemon/agent";
import type { Daemon } from "../daemon/daemon";
import type { TaskRec } from "../daemon/host";
import { active, duration, grantCommand, grantName, inactiveOn, plainReason, scope, TASK_ID, type Grant } from "./policy";

export type GrantRequest =
  | { type: "grants" }
  | { type: "grant"; task: string; grant: string; for?: string }
  | { type: "revoke"; task: string; grant: string };

/** A worker's open request: an approval question for the owner. Only a human client answers it (docs/grants.md). */
export interface GrantAsk {
  id: string;
  task: TaskRec;
  runner: AgentRunner;
  /** As the worker sent it. Resolved again at approval. */
  grant: string;
  /** The canonical grant the owner approves. */
  name: string;
  ms: number;
  at: string;
  text: string;
  input: string;
  timer: ReturnType<typeof setTimeout>;
}

/** An open request waits this long for the owner. */
export const ASK_MS = 3_600_000;

const describe = (task: TaskRec, g: Grant) =>
  `${task.id} ${g.name} until ${new Date(g.expires).toISOString()} — ${scope(g.name)}`;

/** Grants live inside TaskRec. Never look up a saved grant by a reusable worker name. */
export class Grants {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private pending = false;
  /** Open worker requests by question id. They live in memory only: a restart drops them. */
  readonly asks = new Map<string, GrantAsk>();
  /** Called when the open requests change (the daemon pushes its questions). */
  onAsks = () => {};

  constructor(private daemon: Daemon, private now = Date.now, private askMs = ASK_MS) {}

  get controls() {
    return [...new Set([this.daemon.dir, dirname(this.daemon.socketPath)])];
  }

  /** The account owns both files. Cross-check them to catch stale state and interrupted saves. */
  restore(entries: LogEntry[]) {
    const tasks = this.daemon.tasks;
    if (![...tasks.values()].some(t => t.grants?.length)) return;
    const audited = new Map<TaskRec, Map<string, Grant>>();
    if (this.daemon.bus.log.verify().ok) {
      for (const e of entries) {
        if (e.kind !== "grant" && e.kind !== "revoke" && e.kind !== "expire") continue;
        const task = tasks.get(e.to);
        if (!task || task.at !== e.meta?.taskStarted || !Array.isArray(e.meta.grants)) continue;
        const grants = audited.get(task) ?? new Map<string, Grant>();
        for (const g of e.meta.grants) {
          if (e.kind === "grant") grants.set(g.name, g);
          else grants.delete(g.name);
        }
        audited.set(task, grants);
      }
    }
    for (const task of tasks.values()) {
      if (!Array.isArray(task.grants)) {
        delete task.grants;
        continue;
      }
      const dropped: Grant[] = [];
      task.grants = task.grants.filter(g => {
        const match = audited.get(task)?.get(g?.name);
        if (match && match.issued === g.issued && match.expires === g.expires) return true;
        if (g && typeof g.name === "string") dropped.push(g);
        return false;
      });
      if (dropped.length) {
        this.record(task, "expire", dropped, "unverified at restart");
        this.daemon.bus.notice(task.id, "Temporary permissions could not be verified at restart and have been withdrawn.");
      }
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const a of this.asks.values()) clearTimeout(a.timer);
    this.asks.clear();
  }

  close(task: TaskRec) {
    for (const a of [...this.asks.values()]) if (a.task === task) this.drop(a, "expired: the task closed");
    if (!task.grants?.length) return;
    this.record(task, "revoke", task.grants, "task closed");
    delete task.grants;
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    if (this.stopped) return;
    let next = Infinity;
    for (const task of this.daemon.tasks.values()) {
      for (const g of task.grants ?? []) next = Math.min(next, g.expires);
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.sweep(), Math.max(0, next - this.now()));
  }

  sweep() {
    for (const task of this.daemon.tasks.values()) this.current(task);
    for (const a of [...this.asks.values()]) if (!this.live(a)) this.drop(a, "expired: the worker is gone");
    this.schedule();
  }

  private live(a: { task: TaskRec; runner: AgentRunner }) {
    return !this.stopped && this.daemon.tasks.get(a.task.id) === a.task && this.daemon.runners.get(a.task.id) === a.runner;
  }

  /**
   * A worker asks for a grant. Check it now with the CLI rules, then open an approval question for the owner. The
   * orchestrator only hears that it is open: no model tool and no message can answer it.
   */
  ask(id: string, grant: string, why: string, period?: string): string {
    if (this.stopped) throw Error("daemon stopping");
    const task = this.daemon.tasks.get(id);
    const runner = this.daemon.runners.get(id);
    if (!task || task.id !== id || runner?.role !== "worker") throw Error("no worker task");
    const ms = duration(period);
    const time = period ?? "2h";
    const reason = JSON.stringify(plainReason(why));
    const name = grantName(grant, task.readOnly, this.controls);
    if ([...this.asks.values()].some(a => a.task === task && a.name === name)) throw Error(`a request for ${name} already waits for the owner`);
    const note = inactiveOn(name, this.daemon.router.current(id)?.spec.backend);
    const input = [
      grantCommand("grant", id, name, this.daemon.config.dir, time),
      `Task started ${task.at}`,
      scope(name) + (note ? `. ${note}` : ""),
      `Worker reason (untrusted): ${reason}`,
    ].join("\n");
    const owner = this.daemon.owner;
    // The peer message limit applies to requests too.
    this.daemon.bus.grantProposal(id, [
      `Task ${id} requests ${name} for ${time}${note ? ` (${note})` : ""}. Worker reason (untrusted): ${reason}`,
      `${owner} sees an approval question in kmalu view, on the web page and on the phone. Do not relay it and run no command. kmalu tells you the result.`,
    ].join("\n"));
    const ask: GrantAsk = {
      id: `grant-${crypto.randomUUID()}`, task, runner, grant, name, ms, at: new Date().toISOString(), input,
      text: `Task ${id} asks for ${name} for ${time}. Approve?\n${input}`,
      timer: setTimeout(() => this.drop(ask, "expired: nobody answered in time"), this.askMs),
    };
    this.asks.set(ask.id, ask);
    this.onAsks();
    return `Grant request for ${name} (${time}) is waiting for ${owner}. Wait for a kmalu grant notice before using the requested access.`;
  }

  private drop(a: GrantAsk, why: string) {
    if (!this.asks.delete(a.id)) return;
    clearTimeout(a.timer);
    const text = `The grant request for ${a.name} on ${a.task.id} ${why}.`;
    if (this.live(a)) this.daemon.bus.notice(a.task.id, text + " Ask again if you still need it.");
    this.daemon.bus.notice(this.daemon.bus.orchestratorId, text);
    this.onAsks();
  }

  /**
   * The owner answered request `id` from a human client (the daemon checks a phone's passkey first). Applies the
   * grant exactly like `kmalu grant`. Undefined: no such request.
   */
  answer(id: string, allow: boolean, reason = ""): string | undefined {
    const a = this.asks.get(id);
    if (!a) return undefined;
    if (!this.live(a)) {
      this.drop(a, "expired: the worker is gone");
      throw Error("task no longer active");
    }
    this.asks.delete(id);
    clearTimeout(a.timer);
    this.onAsks();
    const { task, name } = a;
    const tell = (text: string) => {
      this.daemon.bus.notice(task.id, text);
      this.daemon.bus.notice(this.daemon.bus.orchestratorId, text);
    };
    if (!allow) {
      this.daemon.bus.log.append({
        at: new Date(this.now()).toISOString(), kind: "deny", from: "user", to: task.id,
        text: `deny ${task.id} ${name} (owner)`, meta: { taskStarted: task.at, grant: name, reason },
      });
      const message = `${this.daemon.owner} denied ${name} for ${task.id}${reason ? `: ${reason}` : ""}`;
      tell(message + ". Continue without it.");
      return message;
    }
    try {
      const message = this.apply(task, a.grant, name, a.ms);
      this.daemon.bus.notice(this.daemon.bus.orchestratorId, message + ".");
      return message;
    } catch (e) {
      tell(`The grant request for ${name} on ${task.id} was refused at approval: ${(e as Error).message}.`);
      throw e;
    }
  }

  /** Grant `name` now: the same record, state and notice for `kmalu grant` and an approved request. */
  private apply(task: TaskRec, grant: string, name: string, ms: number): string {
    const others = this.current(task).filter(g => g.name !== name);
    if (name !== grantName(grant, task.readOnly, this.controls)) throw Error("grant destination changed");
    const issued = this.now();
    const entry = { name, issued, expires: issued + ms };
    this.record(task, "grant", [entry], "owner");
    task.grants = [...others, entry];
    let message = "Granted " + describe(task, entry);
    const note = inactiveOn(name, this.daemon.router.current(task.id)?.spec.backend);
    if (note) message += ". " + note;
    this.schedule();
    this.daemon.save();
    this.daemon.bus.notice(task.id, message + ". Access changes at the turn edge.");
    return message;
  }

  /** Also checked at turn edges, in case the machine slept through the timer. */
  current(task: TaskRec): Grant[] {
    if (!task.grants?.length) return [];
    const now = this.now();
    const controls = this.controls;
    const keep = task.grants.filter(g => active(g, task.readOnly, now, controls));
    if (keep.length !== task.grants.length) {
      const lost = task.grants.filter(g => !keep.includes(g));
      task.grants = keep;
      this.record(task, "expire", lost, "expired or invalid");
      this.daemon.bus.notice(task.id, `Task permissions expired or invalid: ${lost.map(g => g.name).join(", ")}. Access changes at the turn edge.`);
    }
    return task.grants;
  }

  private record(task: TaskRec, kind: "grant" | "revoke" | "expire", grants: Grant[], reason: string) {
    this.daemon.bus.log.append({
      at: new Date(this.now()).toISOString(), kind, from: reason === "owner" ? "user" : "kmalu", to: task.id,
      text: reason === "unverified at restart"
        ? `Dropped ${grants.length} unverified permissions for ${task.id} at restart`
        : `${kind} ${task.id} ${grants.map(g => g.name).join(", ")} (${reason})`,
      meta: { taskStarted: task.at, grants, reason },
    });
  }

  async handle(request: GrantRequest, confirm: (action: string) => Promise<boolean>): Promise<string> {
    if (this.stopped) throw Error("daemon stopping");
    this.sweep();
    if (request.type === "grants") {
      return Array.from(this.daemon.tasks.values()).flatMap(t => t.grants?.map(g => describe(t, g)) ?? []).join("\n") || "no active grants";
    }
    const { task: id, grant } = request;
    const task = this.daemon.tasks.get(id);
    const runner = this.daemon.runners.get(id);
    if (typeof id !== "string" || !TASK_ID.test(id) || !task || task.id !== id || runner?.role !== "worker") throw Error("unknown worker task");
    const adding = request.type === "grant";
    const ms = adding ? duration(request.for) : undefined;
    const name = !adding && (grant === "all" || task.grants?.some(g => g.name === grant))
      ? grant : grantName(grant, adding && task.readOnly, this.controls);
    const matches = (g: Grant) => name === "all" || g.name === name;
    if (!adding && !task.grants?.some(matches)) throw Error("no matching grant");
    if (this.pending) throw Error("another permission change is awaiting approval");
    const command = grantCommand(request.type, id, name, this.daemon.config.dir, adding ? request.for : undefined);
    const detail = adding ? scope(name) : "Withdraw: " + task.grants!.filter(matches).map(g => g.name).join(", ");
    const action = [command, `Task started ${task.at}`, detail].join("\n");
    this.pending = true;
    try {
      if (!(await confirm(action))) throw Error("confirmation failed or timed out");
      // Approval can outlive a worker, the folder, or even the daemon.
      if (!this.live({ task, runner: runner! })) throw Error("task no longer active");
      if (ms !== undefined) return this.apply(task, grant, name, ms);
      const current = this.current(task);
      const revoked = current.filter(matches);
      if (!revoked.length) throw Error("no matching grant");
      this.record(task, "revoke", revoked, "owner");
      task.grants = current.filter(g => !matches(g));
      const message = `Revoked for ${id}: ${revoked.map(g => g.name).join(", ")}`;
      this.schedule();
      this.daemon.save();
      this.daemon.bus.notice(id, message + ". Access changes at the turn edge.");
      return message;
    } finally {
      this.pending = false;
    }
  }
}
