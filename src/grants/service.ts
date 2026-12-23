import { dirname } from "node:path";
import type { LogEntry } from "../bus";
import type { Daemon } from "../daemon/daemon";
import type { TaskRec } from "../daemon/host";
import { active, duration, grantCommand, grantName, scope, TASK_ID, type Grant } from "./policy";

export type GrantRequest =
  | { type: "grants" }
  | { type: "grant"; task: string; grant: string; for?: string }
  | { type: "revoke"; task: string; grant: string };

const describe = (task: TaskRec, g: Grant) =>
  `${task.id} ${g.name} until ${new Date(g.expires).toISOString()} — ${scope(g.name)}`;

/** Grants live inside TaskRec. Never look up a saved grant by a reusable worker name. */
export class Grants {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private pending = false;

  constructor(private daemon: Daemon, private now = Date.now) {}

  private get controls() {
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
  }

  close(task: TaskRec) {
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
    this.schedule();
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
      if (this.stopped || this.daemon.tasks.get(id) !== task || this.daemon.runners.get(id) !== runner) throw Error("task no longer active");
      const current = this.current(task);
      const others = current.filter(g => !matches(g));
      let message: string;
      if (ms !== undefined) {
        if (name !== grantName(grant, task.readOnly, this.controls)) throw Error("grant destination changed");
        const issued = this.now();
        const entry = { name, issued, expires: issued + ms };
        this.record(task, "grant", [entry], "owner");
        task.grants = [...others, entry];
        message = "Granted " + describe(task, entry);
        const backend = this.daemon.router.current(id)?.spec.backend;
        if ((name.startsWith("socket:") || name.startsWith("host:")) && backend && backend !== "claude") {
          message += `. Inactive on the current backend (${backend})`;
        }
      } else {
        const revoked = current.filter(matches);
        if (!revoked.length) throw Error("no matching grant");
        this.record(task, "revoke", revoked, "owner");
        task.grants = others;
        message = `Revoked for ${id}: ${revoked.map(g => g.name).join(", ")}`;
      }
      this.schedule();
      this.daemon.save();
      this.daemon.bus.notice(id, message + ". Access changes at the turn edge.");
      return message;
    } finally {
      this.pending = false;
    }
  }
}
