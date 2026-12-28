import type { GhReadInput, Host, QueueAddInput, QueueMoveInput, ReviewRunInput, ShipInput, TaskStartInput } from "./host";

/** A Host for tests: records every call and answers with fixed text. */
export class FakeHost implements Host {
  readonly calls: { method: string; input: unknown }[] = [];
  /** PR numbers the user approved. */
  approved = new Set<number>();

  private rec(method: string, input: unknown) {
    this.calls.push({ method, input });
  }

  async taskStart(i: TaskStartInput) {
    this.rec("taskStart", i);
    return `started ${i.id ?? "task-1"} in ${i.project}`;
  }
  async taskClose(i: { id: string; force?: boolean }) {
    this.rec("taskClose", i);
    return `closed ${i.id}`;
  }
  async taskStatus(i: { id?: string }) {
    this.rec("taskStatus", i);
    return `status ${i.id ?? "all"}: ok`;
  }
  async ghRead(i: GhReadInput) {
    this.rec("ghRead", i);
    return `gh ${i.kind} ${i.action} ${i.number ?? ""}`.trim();
  }
  async workspaceRead(i: { path?: string; list?: boolean; offset?: number; limit?: number }) {
    this.rec("workspaceRead", i);
    return `workspace ${i.list ? "list" : "read"} ${i.path ?? "."}`;
  }
  async prApproved(pr: number) {
    this.rec("prApproved", { pr });
    return this.approved.has(pr);
  }
  async lgtm(i: { pr: number; repo?: string; project?: string }) {
    this.rec("lgtm", i);
    return `merged-ready ${i.pr}`;
  }
  /** The user said "restart". */
  restartOk = false;
  async restartApproved() {
    this.rec("restartApproved", {});
    return this.restartOk;
  }
  async requestGrant(i: { caller: string; grant: string; why: string; for?: string }) {
    this.rec("requestGrant", i);
    return "grant request open";
  }
  async restartDaemon() {
    this.rec("restartDaemon", {});
    return "restarting";
  }
  async planStart(i: { topic: string; file?: string }) {
    this.rec("planStart", i);
    return `planning ${i.topic}`;
  }
  async planSave(i: { text: string }) {
    this.rec("planSave", i);
    return "saved";
  }
  async planDone(i: { force?: boolean }) {
    this.rec("planDone", i);
    return "planning off";
  }
  async reviewRun(i: ReviewRunInput) {
    this.rec("reviewRun", i);
    return `review started for ${i.caller}`;
  }
  async intakeList(i: { project?: string; kind?: "issue" | "pr" }) {
    this.rec("intakeList", i);
    return `intake ${i.project ?? "all"} ${i.kind ?? "all"}`;
  }
  async gitFetch(i: { caller: string; target?: string }) {
    this.rec("gitFetch", i);
    return `fetched for ${i.caller}`;
  }
  async ship(i: ShipInput) {
    this.rec("ship", i);
    return `shipped ${i.caller}: ${i.title}`;
  }
  async queueAdd(i: QueueAddInput) {
    this.rec("queueAdd", i);
    return `added q1: ${i.title}`;
  }
  async queueMove(i: QueueMoveInput) {
    this.rec("queueMove", i);
    return `moved ${i.id}`;
  }
  async demand() {
    this.rec("demand", {});
    return "demand table";
  }
  async queueList(i: { state?: string; project?: string }) {
    this.rec("queueList", i);
    return "the queue is empty";
  }
}
