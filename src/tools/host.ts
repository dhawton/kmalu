// What the tool server needs from the daemon. The daemon implements `Host` in a later step; tests use `FakeHost`.
import type { Role } from "../backend/types";

export type WorkType = "plan" | "hard" | "build" | "quick" | "scan" | "docs" | "ui";

export interface TaskStartInput {
  project: string;
  /** The task brief the worker starts with. */
  brief: string;
  /** Work type: the router picks the first healthy model of its chain. */
  type?: WorkType;
  /** Override: a model key named by the user. */
  model?: string;
  id?: string;
  readOnly?: boolean;
  /** Umbrella projects: the name of a direct child folder (a Git repo) to work in. Not a GitHub name. */
  repo?: string;
  /** Workspace files (relative paths) to attach to the brief. */
  attach?: string[];
  /** A work queue item id ("q3"): the item becomes working and is linked to the task. */
  queue?: string;
}

export interface QueueAddInput {
  project: string;
  title: string;
  source?: { kind: "issue" | "pr" | "plan" | "asked"; url?: string; repo?: string; number?: number; file?: string };
  state?: "queued" | "next";
}

export interface QueueMoveInput {
  id: string;
  state?: "queued" | "next" | "working" | "review" | "done" | "dropped";
  before?: string;
}

export interface GhReadInput {
  kind: "pr" | "issue" | "checks" | "run" | "log";
  action: "view" | "list" | "diff";
  number?: number;
  repo?: string;
  /** For `log`: tail lines to keep (default 150, at most 400). */
  lines?: number;
}

export interface ReviewRunInput {
  /** Agent id of the caller. */
  caller: string;
  role: Role;
  pr?: number;
  /** owner/name for a PR review, when the workspace folder is not that repo. */
  repo?: string;
  task?: string;
  notes?: string;
}

/** Everything here is async: the daemon may start processes, call GitHub or wait for panes. */
export interface Host {
  taskStart(input: TaskStartInput): Promise<string>;
  taskClose(input: { id: string; force?: boolean }): Promise<string>;
  taskStatus(input: { id?: string }): Promise<string>;
  /** Read-only GitHub query. */
  ghRead(input: GhReadInput): Promise<string>;
  /** Read-only: list a workspace folder (no `path` = the root) or read one text file of the workspace. */
  workspaceRead(input: { path?: string; list?: boolean; offset?: number; limit?: number }): Promise<string>;
  /** True only when the user said "lgtm <pr>" for this PR number. */
  prApproved(pr: number, repo?: string): Promise<boolean>;
  /** Does the project's `lgtm` action (comment, merge or off). */
  lgtm(input: { pr: number; repo?: string; project?: string }): Promise<string>;
  /** True only when the user's latest message to the orchestrator said "restart". */
  restartApproved(): Promise<boolean>;
  /** Start a replacement daemon and stop this one. The agents restore from saved state. */
  restartDaemon(): Promise<string>;
  reviewRun(input: ReviewRunInput): Promise<string>;
  /** Planning mode on: the orchestrator moves to the plan chain from its next turn. `file`: workspace path of the plan. */
  planStart(input: { topic: string; file?: string }): Promise<string>;
  /** Write the whole plan to the plan file (planning mode only). */
  planSave(input: { text: string }): Promise<string>;
  /** Planning mode off: back to the orchestrator model from the next turn. `force` drops a plan that was never saved. */
  planDone(input: { force?: boolean }): Promise<string>;
  /** Fetch origin and prepare the task branch for an offline rebase. */
  gitFetch(input: { caller: string; target?: string }): Promise<string>;
  /** Push the caller's task branch (never another branch) and open its PR, or update the open one's title and body. */
  ship(input: ShipInput): Promise<string>;
  /** The GitHub intake as a short text table (kind, repo#number, title, flags). No bodies. */
  intakeList(input: { project?: string; kind?: "issue" | "pr" }): Promise<string>;
  /** Add an item to the work queue (added by the orchestrator). */
  queueAdd(input: QueueAddInput): Promise<string>;
  /** Move a work queue item to another state or place. */
  queueMove(input: QueueMoveInput): Promise<string>;
  /** The work queue as a short text table. */
  queueList(input: { state?: QueueMoveInput["state"]; project?: string }): Promise<string>;
  /** The demand rows as a short text table. */
  demand(): Promise<string>;
  /** A worker asks the owner for a grant. Opens an approval question. Never grants by itself. */
  requestGrant(input: { caller: string; grant: string; why: string; for?: string }): Promise<string>;
}

export interface ShipInput {
  /** Agent id of the caller: its task decides the worktree and branch. */
  caller: string;
  title: string;
  body: string;
  /** After a rebase: push with --force-with-lease (only ever to the task's own branch). */
  rebased?: boolean;
  draft?: boolean;
  /** Take the PR out of draft (gh pr ready). */
  ready?: boolean;
}
