// The local socket protocol between the kmalu daemon and its clients.
//
// Owner: the daemon. Clients: `kmalu view <agent>` (terminal front end), the tool relay that each backend
// spawns as its MCP server (`kmalu tools`), and the CLI (`kmalu stop`, `kmalu status`).
//
// Transport: a unix socket at `<workspace>/.kmalu/daemon.sock`, mode 0600 (only the user can connect).
// Framing: newline-delimited JSON (NDJSON). One JSON object per line, UTF-8. No line is longer than 16 MiB.
//
// Session:
//   1. The client sends `hello` first. The daemon answers `welcome`, or `error` and closes.
//   2. A tool relay sends `hello { client: "tools", token }`. The token is per agent and per daemon run; it is given
//      to the relay through the private file named by KMALU_TOKEN_FILE. The relay acts as that agent only and may send
//      `tools_list`, `tool_call` and `tool_cancel`.
//   3. A view or CLI sends `hello { client: "view" | "cli" }` with no token. It may not call tools.
//   4. Grouped web pages (docs/web.md, "Grouped pages"): the daemon that serves the page connects to each other
//      workspace in its `[web] group` as `hello { client: "view", group: "<its own workspace folder>" }`. The other
//      daemon answers `error` and closes unless its own `[web] group` lists that folder (real paths compared). Its
//      `welcome` has `group`: the real paths of the folders in its own `[web] group`; the serving daemon checks that
//      its folder is in it too. A `group` client may send only the message types the web page may send.
//
// Versioning: `v` in `hello` and `welcome` is PROTOCOL_VERSION. The daemon refuses a client whose major version
// differs. A change that only adds optional fields or new message types does not bump the version; a client must
// ignore message types and fields it does not know. Any other change bumps it and is announced to the `view` worker.
import type { GrantRequest } from "../grants/service";
import type { AgentRole, AgentState } from "../bus/types";
import type { BackendKind, Provider } from "../backend/types";

export const PROTOCOL_VERSION = 1;

/** Socket file name inside `<workspace>/.kmalu/`. */
export const SOCKET_NAME = "daemon.sock";

/** The orchestrator's agent id. Clients may also say "orchestrator"; the daemon maps it to this id. */
export const ORCHESTRATOR_ALIASES = ["orch", "orchestrator"] as const;

// ---- shared shapes ----------------------------------------------------------------------------------------------

/** One agent as the daemon sees it. */
export interface AgentStatus {
  id: string;
  role: AgentRole;
  state: AgentState;
  /** Extra detail for the state, e.g. the ask kind while `waiting_ask`, or the error while `failed`. */
  detail?: string;
  /** Model in use: roster key and display name. Absent before the first turn or when no model is left. */
  model?: { key: string; name: string; effort?: string; mode?: "planning" };
  task?: string;
  project?: string;
  branch?: string;
  worktree?: string;
  /** Umbrella tasks: the repo folder name. */
  child?: string;
  /** The task still uses a previous project folder. Its bare PR numbers cannot use the current remotes. */
  projectMoved?: boolean;
  /** User inputs and bus messages waiting for the next turn edge. */
  pending: number;
  /** ISO time of the agent's last event (turn start, model output, tool call or result, turn end). */
  lastActivity?: string;
}

/** Health of one backend login (from the check at start and each hour). */
export interface BackendHealth {
  backend: "codex" | "claude" | "opencode";
  provider: string;
  ok: boolean;
  /** Why not ok: rate_limit, quota, out_of_credits, auth, crash, timeout, refused, content_refused, other. */
  reason?: string;
  detail?: string;
  /** When the limit resets, if the backend says (ISO). */
  resetsAt?: string;
  /** Quota left, if the backend says. */
  remaining?: number;
  /** ISO time of the check. */
  checkedAt: string;
}

/** A model the router does not use now, and until when. */
export interface Cooldown {
  model: string;
  provider: string;
  /** ISO time. "" when it has no end time (unhealthy until the next health check says ok). */
  until: string;
  /** rate_limit, quota, auth, crash, timeout, unhealthy, ... */
  reason: string;
}

/**
 * A question to the user (from `ask_user`, the outward-action guard or Claude's question tool), or an approval: a CLI
 * tool call that waits for the user's yes or no. Shown as options 1/2/3.
 */
export interface OpenQuestion {
  /** Message id. Answer with `user_reply { re: id }`. */
  id: string;
  from: string;
  at: string;
  text: string;
  /** Up to 3 options. Empty: free text answer. */
  options: string[];
  /**
   * "approval" (a CLI tool permission, an outward-action ask or a worker grant request): options are yes / no. Answer
   * "yes" to allow, "no" or "no: <reason>" to deny. A phone needs its passkey to answer one. Absent: a question.
   */
  kind?: "question" | "approval";
  /** Approvals: the agent that waits, the tool and its input as text (capped at 4000 characters). */
  agent?: string;
  tool?: string;
  input?: string;
}

/** The orchestrator's planning mode, while it is on. */
export interface PlanningStatus {
  topic: string;
  /** The plan file, relative to the workspace. */
  file: string;
  /** ISO time. */
  since: string;
}

// ---- work queue (docs/daemon.md, "Work queue") --------------------------------------------------------------------

export type QueueState = "queued" | "next" | "working" | "review" | "done" | "dropped";

export interface QueueSource {
  /** asked = typed in by the user or the orchestrator. */
  kind: "issue" | "pr" | "plan" | "asked";
  /** GitHub URL (issue, pr). */
  url?: string;
  /** "owner/name" (issue, pr). */
  repo?: string;
  /** Issue or PR number. */
  number?: number;
  /** Plan file, relative to the workspace (plan). */
  file?: string;
}

/** One piece of work in the queue. Saved in `.kmalu/queue.json`. */
export interface QueueItem {
  /** "q1", "q2", ... never reused. */
  id: string;
  /** A project key from kmalu.toml, or "" (no project). */
  project: string;
  /** One line, max 200 chars. */
  title: string;
  source: QueueSource;
  state: QueueState;
  /** Sort key inside a state, smaller first. */
  order: number;
  addedBy: "orchestrator" | "user";
  /** ISO times. */
  added: string;
  started?: string;
  /** When the item became done or dropped. */
  done?: string;
  /** Task id once started. */
  task?: string;
  /** The worker agent id once started. */
  agent?: string;
  /** The task's PR, when known. */
  pr?: { repo: string; number: number; url: string };
}

/** One line of an agent's transcript (same shape as the session store's Entry). */
export type TranscriptEntry =
  | { ts: string; type: "user"; text: string }
  | { ts: string; type: "assistant"; text: string; model?: string }
  | { ts: string; type: "tool_call"; id: string; name: string; input: unknown }
  | { ts: string; type: "tool_result"; id: string; output: string; isError?: boolean }
  | { ts: string; type: "model_switch"; from: string | null; to: string | null; reason: string; text: string }
  | { ts: string; type: "turn_end"; stopReason: "done" | "interrupted" | "error"; error?: string };

/** Live events of one agent, pushed to subscribed views. */
export type AgentEvent =
  /** A turn begins. `source`: who gave the input. `input` is the full text sent to the model. */
  | { type: "turn_start"; source: "user" | "bus" | "kmalu"; input: string }
  /** A piece of model text (stream it as it comes). */
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; output: string; isError?: boolean }
  /** A one-line notice: a same-model retry, a tool timeout, a reminder. */
  | { type: "warning"; message: string }
  /** The model changed (switch or first pick). `text` is the one line to show, e.g. "kmalu: w1 Sonnet rate-limited, now Sol". */
  | { type: "model"; model: AgentStatus["model"] | null; text?: string }
  | { type: "turn_end"; stopReason: "done" | "interrupted" | "error"; error?: string }
  | { type: "state"; state: AgentState; detail?: string };

// ---- intake (GitHub searches from [[intake]] in kmalu.toml) ----------------------------------------------------

/** One issue or PR from the intake searches. Never holds a body, a description or comments. */
export interface IntakeItem {
  kind: "issue" | "pr";
  /** "owner/name" */
  repo: string;
  number: number;
  title: string;
  url: string;
  /** Project key, or "" (Other). */
  project: string;
  labels: string[];
  milestone?: string;
  /** Logins. */
  assignees: string[];
  /** Login. */
  author: string;
  /** The viewer is an assignee. */
  assignedToMe: boolean;
  /** ISO times. */
  created: string;
  updated: string;
  // PRs only:
  draft?: boolean;
  ci?: "passing" | "failing" | "pending" | "none";
  review?: "approved" | "changes_requested" | "review_required" | "none";
  mergeable?: "yes" | "no" | "unknown";
  /** review: review requested from the viewer. lgtm: the viewer is the author, not draft, CI passing, not approved yet. */
  needsMe?: "review" | "lgtm";
}

export interface IntakeState {
  /** ISO time of the last good poll. */
  fetched?: string;
  /** Merged over all queries, one per url. Sorted: assignedToMe, needsMe, then updated (newest first). */
  items: IntakeItem[];
  /** The last poll error (one line). A good poll clears it. */
  error?: string;
}

/** A project key from kmalu.toml and its GitHub repos ("owner/name"), from the `origin` remotes. */
export interface ProjectRepos {
  name: string;
  repos: string[];
}

// ---- metrics and demand (docs/daemon.md, "Metrics and demand") ---------------------------------------------------

/** The parts of a demand score. Each counts 1 per thing. */
export interface DemandParts {
  /** Intake issues of the project whose url is not in the open queue. */
  incoming: number;
  /** Intake PRs that need action: needsMe set, CI failing or changes requested. */
  prs: number;
  /** Queue items in queued or next. */
  queued: number;
  /** Open questions whose asking agent works on the project. */
  questions: number;
  /** Intake items assigned to the viewer. */
  assigned: number;
}

export interface DemandRow {
  /** Project key, "" = Other. */
  project: string;
  /** Sum of the parts, now. */
  score: number;
  parts: DemandParts;
  /** Daily score, 14 values, oldest first. The last one is today (= score). */
  history: number[];
}

/** For the project page: today and the last 14 days. */
export interface ProjectStats {
  project: string;
  /** Intake counts now. */
  openIssues: number;
  openPrs: number;
  /** Queue items started / done in 14 days (today included). */
  started14: number;
  done14: number;
  /** Queue items whose PR merged in 14 days. */
  merged14: number;
  /** Median wait of answered questions in 14 days. Absent when none was answered. */
  questionWaitMs14?: number;
}

export interface Metrics {
  /** status.projects order, then "" (Other) when it has a non-zero part. */
  demand: DemandRow[];
  projects: ProjectStats[];
  /** ISO time of the last change. */
  updated: string;
}

// ---- model usage (docs/daemon.md, "Model usage") -------------------------------------------------------------------

/** Days a `usage` request may ask for. */
export type UsageDays = 7 | 14 | 30 | 90;

/** How a backend logs in: a subscription login (flat fee) or an API key (pays per token). */
export type UsageAuth = "login" | "api_key";

/**
 * The turns of one day, model, backend, role, project and auth kind, added up. Token counts are per turn totals.
 * `costUsd` adds only the priced turns; `unpricedTurns` counts the turns with no known cost (their cost is unknown, not
 * 0). With `auth: "login"` the cost is an estimate at API prices: a subscription pays a flat fee.
 */
export interface UsageRow {
  /** Local day, YYYY-MM-DD. */
  day: string;
  /** Model id as the backend reports it (e.g. "claude-sonnet-4-5"). */
  model: string;
  provider: Provider;
  backend: BackendKind;
  role: AgentRole;
  /**
   * What the model was used for: the chain of the agent ("plan", "hard", "build", "quick", "scan", "docs", "ui",
   * "review", "orchestrator") or "summary" for a transcript summary. "" = not recorded (a line from an older kmalu).
   */
  work: string;
  /** Project key, "" = no project. */
  project: string;
  auth: UsageAuth;
  turns: number;
  /** Input tokens without cache reads and cache writes. */
  input: number;
  /** Output tokens, reasoning included. */
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Reasoning tokens (part of `output`), when the backend reports them. */
  reasoning: number;
  costUsd: number;
  unpricedTurns: number;
  /** Turns whose cost came from the CLI itself (the rest of the priced turns used the price table). */
  cliCostTurns: number;
  /** Sum of turn durations. */
  ms: number;
}

/** One model's part of an agent's usage. */
export interface UsageModelTotals {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  unpricedTurns: number;
}

/** One agent over the whole range. An agent id can come back after a restart: it is one entry per id and project. */
export interface UsageAgent {
  agent: string;
  role: AgentRole;
  project: string;
  /** The `work` of its last turn that was not a summary (see UsageRow.work). */
  work: string;
  /** Model ids it used, most turns first. */
  models: string[];
  /** The same totals as below, per model id. */
  byModel: Record<string, UsageModelTotals>;
  /** Totals by local day, only for days with turns. */
  byDay: Record<string, UsageModelTotals>;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  unpricedTurns: number;
  /** ISO times of its first and last turn end in the range. */
  first: string;
  last: string;
}

/**
 * Worker history (docs/daemon.md, "Worker history"): one run of a worker or reviewer agent, open or closed.
 * kmalu keeps a record for 30 days after the run closes.
 */
export interface WorkerRecord {
  /** Names this run: "<agent id>@<started>". An agent id can come back later as a new run. */
  key: string;
  agent: string;
  role: "worker" | "reviewer";
  /** Project key, "" = none. */
  project: string;
  /** Umbrella tasks: the repo folder name. */
  child?: string;
  /** The first line of the brief, at most 200 characters. */
  title: string;
  branch?: string;
  base?: string;
  worktree?: string;
  readOnly?: boolean;
  /** What the run was for (see UsageRow.work): a work type, or "review". */
  work?: string;
  /** The work queue item of the task. */
  queue?: string;
  /** Reviewers: the task id or label under review. */
  reviewOf?: string;
  pr?: { repo: string; number: number; url: string };
  /** ISO times. `closed` is absent while the run is open. */
  started: string;
  closed?: string;
  /** How a closed run ended: "done" = it reported done; "closed" = closed before that; "failed" = it ended on an error. */
  outcome?: "done" | "closed" | "failed";
  /** Only for an open run: what it does now. */
  live?: {
    state: AgentState;
    detail?: string;
    model?: { key: string; name: string; effort?: string };
    /** ISO time of its last event. */
    lastActivity?: string;
    pending: number;
    /** One line on its last step: the last tool call (name and a short input), or the start of its last text. */
    doing?: string;
    /** The task list it keeps in its own tool. Absent: it keeps none. */
    tasks?: WorkerTasks;
  };
  /** Model ids it used, most turns first. */
  models: string[];
  /** Usage of the whole run. */
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  unpricedTurns: number;
  /** False: kmalu made this record from usage lines only, because the run started before kmalu kept worker records. */
  recorded: boolean;
}

/** The task list of a run, from the worker's own tool (docs/daemon.md, "Worker task lists"). Never empty. */
export interface WorkerTasks {
  items: { text: string; state: "todo" | "doing" | "done" }[];
  done: number;
  total: number;
  /** ISO time of the list's last change. */
  at: string;
}

/** The answer to `workers`: every run that is open or that closed in the last 30 days. */
export interface WorkersReport {
  /** Open runs, most recent activity first. */
  open: WorkerRecord[];
  /** Closed runs, most recently closed first. */
  closed: WorkerRecord[];
}

/** One finished model turn of a run, for the charts. */
export interface WorkerTurn {
  /** ISO time of the turn's end. */
  t: string;
  model: string;
  work?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Absent when the turn has no price. */
  costUsd?: number;
}

/** The answer to `worker`: one run with its turns. */
export interface WorkerDetail {
  worker: WorkerRecord;
  /** The whole brief, at most 4000 characters. */
  brief?: string;
  /** Usage per model id. */
  byModel: Record<string, UsageModelTotals>;
  /** Oldest first. */
  turns: WorkerTurn[];
  /** True when a chat log exists for the run (`worker_history` reads it). */
  transcript: boolean;
  /** The run's last task list, also for a closed run. Absent: it kept none. */
  tasks?: WorkerTasks;
}

// ---- insights (docs/daemon.md, "Limits and forecast", "Burn rate" and "Machine stats") -----------------------------

/**
 * ok: fine at the recent rate. tight: 85% or more at the reset. over: it reaches 100% before the reset (`runsOutAt`).
 * exhausted: 100% used now (`resetsAt` says when it is back). unknown: too few recent readings, or the window has
 * reset since the last reading.
 */
export type LimitRisk = "ok" | "tight" | "over" | "exhausted" | "unknown";

/** One limit window of a subscription login. */
export interface LimitWindow {
  /** "5h", "week", "week (opus)", or the provider's own name. */
  name: string;
  /** Length of the window, when known. */
  minutes?: number;
  /** Used part at `readAt`, 0 to 100 (or more). */
  usedPercent: number;
  /** ISO time. In the past: the window has reset and no reading came since. */
  resetsAt?: string;
  /** ISO time of the last reading. */
  readAt: string;
  /** Percent that an even use would have reached now. */
  pacePercent?: number;
  /** Percent per hour, from the readings of the last 3 hours. */
  percentPerHour?: number;
  /** Percent at the reset at the recent rate. Can be over 100. */
  projectedPercent?: number;
  /** ISO time when it reaches 100% at the recent rate. Only with risk "over". */
  runsOutAt?: string;
  risk: LimitRisk;
  /** The readings since the window began, oldest first, at most 200 (thinned out), `readAt` included. */
  history: { t: string; usedPercent: number }[];
}

export interface LimitSubscription {
  backend: BackendKind;
  provider: string;
  /** For people: "Claude", "Codex", "OpenCode Go". */
  label: string;
  /** Shortest window first. Empty: no reading yet, or no source (`note` says which). */
  windows: LimitWindow[];
  note?: string;
}

/** The answer to `limits`: every subscription login of the workspace. API keys have no limit window. */
export interface LimitsReport {
  subscriptions: LimitSubscription[];
  /** ISO time the report was made. */
  generated: string;
}

/** What one project or one worker run used in the last hour. */
export interface BurnRow {
  kind: "project" | "worker";
  /** The project key ("" = no project), or the run's `WorkerRecord.key`. */
  key: string;
  /** For people: the project key, or the agent id. */
  label: string;
  /** Project key, "" = none. */
  project: string;
  turns: number;
  /** All tokens: input, output, cache reads and cache writes. */
  tokensPerHour: number;
  /** Adds only the priced turns. Absent: no turn has a price. */
  costPerHour?: number;
  /** Turns with no known cost. */
  unpricedTurns: number;
  /** Its part of each limit window's recent rate, estimated. Absent: no window with a rate that it used. */
  limits?: { backend: BackendKind; provider: string; window: string; percentPerHour: number }[];
  /** Model ids, most turns first. */
  models: string[];
  /** ISO time of its last turn's end. */
  last: string;
}

/** The answer to `burn`. Projects and workers show the same turns in two ways: do not add them up. */
export interface BurnReport {
  /** Projects first, then workers; most tokens first. */
  rows: BurnRow[];
  windowMinutes: 60;
  /** ISO time the report was made. */
  generated: string;
}

/** The computer that runs the daemon. */
export interface MachineSample {
  /** ISO time. In `history`: the start of the 5 minutes that it averages. */
  t: string;
  /** All cores together, 0 to 100. */
  cpuPercent: number;
  memPercent: number;
  /** The disk that holds the workspace. */
  diskPercent: number;
  /** Load average of the last minute. */
  load1?: number;
  /** Power that the computer uses. Only where the system says it. */
  watts?: number;
  /** CPU temperature. Only where the system says it. */
  celsius?: number;
}

/** The answer to `machine`. */
export interface MachineReport {
  host: { os: string; cores: number; memBytes: number; diskBytes: number };
  /** Absent: no sample yet (just started), or the system gives none. */
  now?: MachineSample;
  /** The last 24 hours, one per 5 minutes, oldest first. Starts empty with the daemon. A time without samples is missing. */
  history: MachineSample[];
}

export interface UsageReport {
  /** What one bucket of `days` is: a local day, or a local hour (the answer to `hours: 24`). */
  unit: "day" | "hour";
  /**
   * The buckets of the range, oldest first. Unit "day": local days (YYYY-MM-DD), the last one is today. Unit "hour": the
   * last 24 local hours (YYYY-MM-DDTHH), the last one is the current hour. `rows[].day`, `workersPerDay` and
   * `agents[].byDay` use the same keys. When the clock goes back, two real hours share one key: then 23 keys.
   */
  days: string[];
  /** Sorted by day, then model. Only rows with turns. */
  rows: UsageRow[];
  /** Distinct worker agents with at least one turn, per day. Every day of `days` is a key (0 when none). */
  workersPerDay: Record<string, number>;
  /** Most recent `last` first. */
  agents: UsageAgent[];
  /** The date of the built-in price table (YYYY-MM-DD). Absent when no turn used it. */
  pricesAsOf?: string;
  /** ISO time the report was made. */
  generated: string;
}

// ---- client → daemon --------------------------------------------------------------------------------------------

export type ClientMessage =
  | GrantRequest
  /** Interactive CLI acknowledges the validated operation on this connection. */
  | { type: "grant_confirm"; id: string }
  /** `group`: the web page of this workspace folder asks (see "Session" above). View clients only. */
  | { type: "hello"; v: number; client: "view" | "tools" | "cli"; token?: string; group?: string }
  // view / cli
  /** All agents and the open questions. Answered with `status`. */
  | { type: "status" }
  /**
   * Follow one agent: the daemon sends `history` (the transcript so far, last `tail` entries, default 200) and then
   * `event` messages until `unsubscribe` or the socket closes. A client may follow several agents.
   */
  | { type: "subscribe"; agent: string; tail?: number }
  | { type: "unsubscribe"; agent: string }
  /**
   * Older transcript entries of one agent: those before `before` (the `ts` of the oldest entry the client has),
   * oldest first, at most `limit` (default 200, max 500). Answered with `history` that carries the same `before`.
   */
  | { type: "history_before"; agent: string; before: string; limit?: number }
  /**
   * The user typed into an agent's pane. Starts a turn now if the agent is idle, else waits for the turn edge.
   * `id` names the input. With `replace`, the waiting input `id` gets the new text; if it already ran, the text is
   * a new input.
   */
  | { type: "input"; agent: string; text: string; id?: string; replace?: boolean }
  /** Stop the agent's current turn (like Esc). */
  | { type: "interrupt"; agent: string }
  /** Answer an open question. `text` is the chosen option's text or free text. Goes to the orchestrator. */
  | { type: "user_reply"; re: string; text: string }
  /** Stop the daemon and all agents (`kmalu stop`). Answered with `ok`, then the daemon exits. */
  | { type: "shutdown" }
  /** Start a replacement daemon (the installed binary), then stop this one like `shutdown`. Answered with `ok`, or `error` and the daemon keeps running. */
  | { type: "restart" }
  /** CLI only (`kmalu web`): a one-time login link for the web page. Answered with `web_login`, or `error` when the page is off. */
  | { type: "web_login" }
  /** Run the intake searches now. Answered with `ok`; an `intake` push follows when the poll ends. */
  | { type: "intake_refresh" }
  /**
   * Model usage of the last `days` local days (default 30), today included, or of the last 24 hours by hour (`hours`,
   * not with `days`). Answered with `usage`.
   */
  | { type: "usage"; days?: UsageDays; hours?: 24 }
  /** Worker history: the open runs and the runs that closed in the last 30 days. Answered with `workers`. */
  | { type: "workers" }
  /** One run by its `WorkerRecord.key`. Answered with `worker`, or `error` for an unknown key. */
  | { type: "worker"; key: string }
  /**
   * The chat log of one run, open or closed: the entries between its start and its close, oldest first. Without
   * `before` the newest `limit` entries (default 200, max 500); with it, those before that `ts`. Answered with
   * `worker_history`.
   */
  | { type: "worker_history"; key: string; before?: string; limit?: number }
  /** Limit windows of each subscription login, with a forecast. Web page only. Answered with `limits`. */
  | { type: "limits" }
  /** What used a model in the last 60 minutes. Web page only. Answered with `burn`. */
  | { type: "burn" }
  /** The daemon's computer, now and over 24 hours. Web page only. Answered with `machine`. */
  | { type: "machine" }
  /** Add to the work queue (`addedBy: "user"`). Answered with `ok` and a `queue` push. Default source `{ kind: "asked" }`, state "queued". */
  | { type: "queue_add"; project: string; title: string; source?: QueueSource; state?: "queued" | "next" }
  /**
   * Move a queue item. `state`: queued, next, review, done or dropped (working comes only from task_start). `before`:
   * put it just before that item (same state); absent = at the end of the state. Answered with `ok` and a `queue` push.
   */
  | { type: "queue_move"; id: string; state?: QueueState; before?: string }
  /**
   * Start planning mode for the user (like the `plan_start` tool). `file`: go on with an existing plan file. Answered
   * with `ok` and a `planning` push, or `error` (planning is on already, bad file).
   */
  | { type: "plan_start"; topic: string; file?: string }
  /**
   * End planning mode for the user (like the `plan_done` tool): the orchestrator starts the work for the plan. With
   * `force`, the plan is dropped and no work starts. Answered with `ok` and a `planning` push, or `error` (planning is
   * off, the plan file is not saved and no `force`).
   */
  | { type: "plan_done"; force?: boolean }
  /**
   * CLI only (`kmalu pair`): a one-time pairing code for a phone (docs/phone.md). `name`: the name of the phone.
   * Answered with `phone_pair_code`, or `error` (phone off, no LAN listener, name taken).
   */
  | { type: "phone_pair_code"; name?: string }
  /** CLI only (`kmalu devices`): the paired passkeys and device keys. Answered with `devices`. */
  | { type: "devices_list" }
  /** Local CLI only. */
  | { type: "devices_restart"; name: string; allow: boolean }
  /** CLI only (`kmalu devices revoke`): remove the passkeys and devices with this name. Answered with `devices_revoked` or `error`. */
  | { type: "devices_revoke"; name: string }
  // tool relay
  /** The tools of the relay's agent. Answered with `tools`. */
  | { type: "tools_list"; id: string }
  /** Run one tool as the relay's agent. Answered with `tool_result` (same id). */
  | { type: "tool_call"; id: string; name: string; arguments: unknown }
  /** The backend cancelled a running call (e.g. the turn was interrupted). */
  | { type: "tool_cancel"; id: string };

// ---- daemon → client --------------------------------------------------------------------------------------------

export interface ToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface WebCertificate {
  source: "acme" | "self-signed" | "own";
  fingerprint: string;
  names: string[];
  daysLeft: number;
  error?: string;
}

/** One paired passkey or device key, as `kmalu devices` shows it. Never key material. */
export interface PhoneEntry {
  name: string;
  /** ISO times. */
  created: string;
  lastUsed: string | null;
  /** Passkeys only. */
  restart?: boolean;
  /** Device keys only. */
  expires?: string;
}

export interface RestartImpact {
  agents: number;
  busy: number;
  tasks: number;
  reviews: number;
  questions: number;
}

export interface RestartOffer {
  id: string;
  workspace: string;
  instance: string;
  route: "lan" | "relay";
  expires: string;
  impact: RestartImpact;
}

export type DaemonMessage =
  | { type: "grant_prompt"; id: string; action: string }
  | { type: "grant_result"; text: string }
  /** `group`: the real paths of the folders in this daemon's `[web] group` (absent: an older daemon). */
  | { type: "welcome"; v: number; workspace: string; profile: string; pid: number; owner: string; agent?: string; group?: string[] }
  /** `re`: the request type or id it answers, when there is one. A fatal error closes the socket after it. */
  | { type: "error"; message: string; re?: string }
  | { type: "ok"; re: string }
  | { type: "status"; restart?: { instance: string; mode: "allowed" | "managed" | "blocked" }; agents: AgentStatus[]; questions: OpenQuestion[]; backends?: BackendHealth[]; cooldowns?: Cooldown[]; orchestratorAccess?: "tools" | "full"; web?: string; webCertificate?: WebCertificate; intake?: IntakeState; projects?: ProjectRepos[]; queue?: QueueItem[]; metrics?: Metrics; planning?: PlanningStatus }
  /** Pushed to every view when an agent appears, goes away or changes state or model. */
  | { type: "agents"; agents: AgentStatus[] }
  /** Pushed to every view when the set of open questions changes. */
  | { type: "questions"; questions: OpenQuestion[] }
  /** `before`: set when it answers `history_before`. */
  | { type: "history"; agent: string; entries: TranscriptEntry[]; before?: string }
  /** Phone sessions only: the first sealed message (docs/phone.md). */
  | { type: "phone_welcome"; deviceId: string; expires: string; workspace: string }
  | ({ type: "restart_offer" } & RestartOffer)
  | { type: "restart_accepted"; id: string; workspace: string; instance: string }
  | { type: "event"; agent: string; event: AgentEvent }
  /** Pushed to every view when the work queue changes. All items, sorted by state, then order. */
  | { type: "queue"; items: QueueItem[] }
  /** One-line notices for the user (model and route switches, failed agents). Pushed to every view. */
  | { type: "notice"; text: string; at: string }
  /** Pushed to every view when the intake data changes (each poll, good or failed). */
  | { type: "intake"; intake: IntakeState }
  /** Pushed to every view when planning mode starts or ends. `null`: off. */
  | { type: "planning"; planning: PlanningStatus | null }
  /** Pushed to every view when the metrics change, at most once every 10 s. */
  | { type: "metrics"; metrics: Metrics }
  /** The answer to `usage`. */
  | { type: "usage"; usage: UsageReport }
  /** The answer to `workers`. */
  | { type: "workers"; workers: WorkersReport }
  /** The answer to `worker`. */
  | { type: "worker"; worker: WorkerDetail }
  /** The answer to `worker_history`. `more`: older entries of the run exist. `before` repeats the request's. */
  | { type: "worker_history"; key: string; entries: TranscriptEntry[]; more: boolean; before?: string }
  /** The answer to `limits`. */
  | { type: "limits"; limits: LimitsReport }
  /** The answer to `burn`. */
  | { type: "burn"; burn: BurnReport }
  /** The answer to `machine`. */
  | { type: "machine"; machine: MachineReport }
  /** The login link for `web_login` (valid once, for 10 minutes). */
  | { type: "web_login"; url: string; certificate?: WebCertificate; alternatives?: string[]; wildcard?: string }
  /** A pairing code for `phone_pair_code`. `host`: the LAN page as `<host>:<port>`. `url`: the QR payload. */
  | { type: "phone_pair_code"; host: string; code: string; name: string; url: string; expires: string }
  | { type: "devices"; passkeys: PhoneEntry[]; devices: PhoneEntry[] }
  | { type: "devices_restart"; name: string; allow: boolean }
  | { type: "devices_revoked"; name: string; passkeys: number; devices: number }
  | { type: "tools"; id: string; tools: ToolInfo[] }
  | { type: "tool_result"; id: string; text: string; isError?: boolean }
  /** Web page only: the state of a grouped workspace changed (the web server sends it, not a daemon). */
  | { type: "peer"; peer: GroupMember };

// ---- grouped web pages (docs/web.md, "Grouped pages") -------------------------------------------------------------

/**
 * One workspace of a web page. `state`: online (connected and grouped), not_grouped (the other side does not list
 * this workspace, or its kmalu is too old), offline (no daemon answers), connecting (not checked yet).
 */
export interface GroupMember {
  /** The workspace label: its name from kmalu.toml. */
  name: string;
  machine: string;
  /** Always true: a group never spans machines. */
  local: boolean;
  /** The page's own workspace (the daemon that serves it). */
  own?: boolean;
  /** The workspace folder (real path). */
  dir: string;
  state: "online" | "not_grouped" | "offline" | "connecting";
  online: boolean;
  grouped: boolean;
  /** Why not online, one line. */
  reason?: string;
}

/**
 * Between the web server and the browser, every message carries `workspace`: the label of the workspace it comes
 * from or goes to. A browser message without it goes to the page's own workspace.
 */
export type ForWorkspace<T> = T & { workspace?: string };

// ---- helpers ----------------------------------------------------------------------------------------------------

export function encode(msg: ClientMessage | DaemonMessage): string {
  return `${JSON.stringify(msg)}\n`;
}

/** Splits a byte stream into messages. Feed it chunks; it calls `onMessage` per complete line. Bad JSON is skipped. */
export class LineDecoder<T = unknown> {
  private buf = "";
  private dec = new TextDecoder();
  constructor(private onMessage: (msg: T) => void, private onBad?: (line: string) => void) {}

  push(chunk: Uint8Array | string): void {
    this.buf += typeof chunk === "string" ? chunk : this.dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg: T;
      try {
        msg = JSON.parse(line) as T;
      } catch {
        this.onBad?.(line);
        continue;
      }
      this.onMessage(msg);
    }
  }
}
