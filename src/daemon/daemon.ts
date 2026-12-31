// The kmalu daemon: one process per workspace. It holds the bus, the router, every agent's loop and the socket that
// views and tool relays connect to.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { ClaudeBackend } from "../backend/claude";
import { CodexBackend } from "../backend/codex";
import { OpencodeBackend } from "../backend/opencode";
import type { WorkerAccess } from "../backend/process";
import type { Backend, Health, LimitReading, McpServerSpec, ModelSpec, Role, TurnUsage } from "../backend/types";
import { Grants } from "../grants/service";
import { Bus, BusError, HashLog, holdLock, ORCH, USER, type BusEvent, type Message } from "../bus";
import { expandPath, type Config } from "../config";
import { resolvePromptPath } from "../config/prompt-path";
import { FileState, Router, statePath, type Assignment, type RetryPolicy, type SavedRefusals, type SwitchRecord } from "../router";
import { startRelay, tokenSource, type RelayHandle } from "../relay";
import { PhoneAudit } from "../phone/audit";
import { NO_RESTART, PhoneHub, type PasskeyNeed } from "../phone/hub";
import { Pipe } from "../phone/pipe";
import { ModelSummarizer, SessionStore, type Entry } from "../session";
import { buildTools, OutwardGuard, type ScriptToolSpec, type ToolDef } from "../tools";
import { selfCommand } from "../self";
import { chatCommand } from "./chat-commands";
import { prepareReload, readChatConfig, retargetsApproval } from "./chat";
import { AgentRunner, type RunnerHost } from "./agent";
import { daemonCommand, launchDetached, launchVerified, serviceRestartCommand, type Launcher } from "./launch";
import { DaemonHost, realExec, type Exec, type SavedReview, type TaskRec } from "./host";
import type { Herd } from "./herdr";
import { fill, ORCHESTRATOR_FULL_LINE, ORCHESTRATOR_QUESTIONS, ORCHESTRATOR_QUEUE, planningPrompt, REVIEWER_PROMPT, WORKER_PROMPT } from "./prompts";
import { QueueError, WorkQueue } from "../queue/queue";
import { checkPlanPath, writeWorkspaceMarkdown } from "../tools/workspace-files";
import { PROTOCOL_VERSION, SOCKET_NAME, ORCHESTRATOR_ALIASES, type AgentEvent, type AgentStatus, type BackendHealth, type ClientMessage, type DaemonMessage, type Cooldown, type OpenQuestion, type PlanningStatus, type QueueItem } from "./protocol";
import { SOCKET_ENV, TOKEN_FILE_ENV } from "./relay";
import { SocketServer, type Conn } from "./server";
import { formatVersion, getVersion } from "../version";
import { listenPlan } from "../web/listen";
import { badFields, WEB_ALLOWED, WebServer } from "../web/server";
import { GroupBridge, groupDirs, groupRefusal, realDir } from "../web/group";
import { ghSource, Intake, prStates, type IntakeSource } from "../intake";
import { MetricsTracker } from "../metrics/metrics";
import { UsageLog, usageRange } from "../usage/log";
import { turnCost } from "../usage/prices";
import { burnReport } from "../usage/burn";
import { LimitLog, type Login } from "../limits/limits";
import { Machine, systemReader, type MachineReader } from "../machine/machine";
import { WorkerLog, type WorkerRun } from "../workers/log";
import { doing, historyPage, isStep, listRuns, runEntries, workerDetail, workersReport, type Live, type RunView } from "../workers/report";
import { TaskReader } from "../workers/tasks";
import { Devices } from "../phone/devices";
import { NAME, pairUrl, Pairing } from "../phone/pair";

export { CLI_PATH } from "../self";

export interface DaemonOptions {
  config: Config;
  /** Makes a backend for a model. Default: the real Codex, Claude and OpenCode adapters. */
  backend?: (spec: ModelSpec, role: Role, access?: WorkerAccess) => Backend;
  /** herdr panes. Null: run without panes (agents still run; `kmalu view <id>` works in any terminal). */
  herd?: Herd | null;
  /** Runs git and gh. */
  exec?: Exec;
  /** The command a backend spawns as its MCP server. Default: this bun running `kmalu tools`. */
  toolCommand?: string[];
  /** The command run in an agent's pane. Default: `kmalu view <agent> --dir <workspace>`. */
  viewCommand?: (agent: string) => string[];
  retry?: Partial<RetryPolicy>;
  /** Health check period. 0 turns the loop off (the check at start still runs unless `healthAtStart` is false). */
  healthIntervalMs?: number;
  healthAtStart?: boolean;
  toolTimeoutMs?: number;
  /** How often failed agents are tried again when a model of theirs is usable. Default 60 s. 0: off. */
  retryFailedMs?: number;
  /** How long a review may run before missing reviewers count as failed. */
  reviewTimeoutMs?: number;
  socketPath?: string;
  /** Starts the replacement daemon on restart. Default: the installed kmalu, detached. Tests pass a fake. */
  launch?: Launcher;
  /** Environment, platform and cgroup text used to spot `kmalu service`. Default: this process. */
  env?: Record<string, string | undefined>;
  platform?: string;
  cgroup?: string;
  grantClock?: () => number;
  /** How long a worker's grant request waits for the owner. Default 1 hour. */
  grantAskMs?: number;
  /** Where the web page's log lines go. Default: stderr (the daemon log). */
  webLog?: (line: string) => void;
  /** How often a grouped page tries a peer workspace again. Default 10 s. */
  groupRetryMs?: number;
  /** Runs the intake searches. Default: `gh api graphql` through `exec`. */
  intakeSource?: IntakeSource;
  /** Intake poll period. Default 5 minutes. 0: no timer (the poll at start and `intake_refresh` still run). */
  intakeIntervalMs?: number;
  /** The metrics clock (day lines, push throttle). Default: Date.now. */
  metricsNow?: () => number;
  /** Runs a delayed metrics push. Default: setTimeout. */
  metricsLater?: (fn: () => void, ms: number) => () => void;
  /** Reads CPU, memory and disk for the machine stats. Default: this computer. */
  machineReader?: MachineReader;
}

interface SavedAgent {
  id: string;
  role: Role;
  cwd: string;
  assignment: Assignment;
  task?: TaskRec;
  session?: { id: string; target: string };
  escalated?: boolean;
  /** Models that refused the content of this agent's current task (kept across a restart). */
  refused?: SavedRefusals;
}

/** Planning mode of the orchestrator. */
export interface Planning {
  topic: string;
  /** The plan file (workspace path). */
  file: string;
  since: string;
  /** The orchestrator's assignment before planning: it goes back to it at plan_done. */
  before: Assignment;
}

interface SavedState {
  v: 1;
  agents: SavedAgent[];
  /** Planning mode, when on. */
  planning?: Planning;
  queues: Record<string, Message[]>;
  approvedPrs: string[];
  /** Reviews open at shutdown (absent in older files). */
  reviews?: SavedReview[];
}

export class DaemonLockedError extends Error {}

/** Where user text came from: a phone (its device id, and whether a passkey assertion over the text held). */
export interface UserSource {
  phone: string;
  passkey: boolean;
}

/** A phone message the daemon refuses. The message is what the phone gets (`approval_needs_passkey`, NO_RESTART). */
export class PhoneRefusal extends Error {}

/** The user asks for a restart: the message starts with "restart" (after "please", "ok" ...). "don't restart" does not count. */
const RESTART_REQUEST = /^\s*(?:(?:please|pls|ok|okay|yes|go ahead and)[,\s]+)*restart(?:\s+(?:the\s+)?(?:kmalu\s+)?(?:daemon|kmalu|it|now|please))*\s*[.!]?\s*$/i;
const PENDING_APPROVAL = "Project changes would redirect an outstanding PR approval. Finish that approval first.";

export function kmaluDir(config: Config) {
  return join(config.dir, ".kmalu");
}

export class Daemon {
  readonly config: Config;
  readonly dir: string;
  readonly socketPath: string;
  bus!: Bus;
  router!: Router;
  readonly runners = new Map<string, AgentRunner>();
  readonly tasks = new Map<string, TaskRec>();
  readonly guard!: OutwardGuard;
  host!: DaemonHost;
  readonly owner: string;
  readonly grants: Grants;
  private tokens = new Map<string, string>();
  private lastActivity = new Map<string, number>();
  private summarizers = new Map<string, ModelSummarizer>();
  /** Last health check per backend login. */
  readonly health = new Map<string, BackendHealth>();
  private tools = new Map<string, Map<string, ToolDef>>();
  private calls = new Map<string, AbortController>();
  private server?: SocketServer;
  /** The web page server, while it runs. */
  web?: WebServer;
  /** Paired phones (`.kmalu/devices.json`, docs/phone.md). */
  readonly devices: Devices;
  /** Phone pairing codes and steps, when `[phone] enabled`. */
  pairing?: Pairing;
  /** Phone sessions (LAN `/phone` and the relay pipe), when `[phone] enabled`. */
  phone?: PhoneHub;
  /** `.kmalu/phone-audit.jsonl`: what phones did (docs/phone.md, "Audit log"). */
  readonly phoneAudit: PhoneAudit;
  /** The relay pipe, when `[relay] pipe`. */
  pipe?: Pipe;
  /** GitHub intake ([[intake]] searches) and the project repos. */
  intake!: Intake;
  private lock?: { release(): void };
  private healthTimer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setInterval>;
  private scriptTools: ScriptToolSpec[] = [];
  private stopping = false;
  private restarting = false;
  private reloading = false;
  private readonly version = formatVersion(getVersion());
  readonly updateController = new AbortController();
  private updating = false;
  replacement?: Bun.Subprocess;
  /** A non-zero exit asks a matching generated service manager for a replacement. */
  exitCode = 0;
  /** The user's latest message to the orchestrator said "restart". Cleared by a restart. */
  restartApproved = false;
  private relay: RelayHandle | null = null;
  private questionIds = "";
  private loaded = false;
  private stoppedPromise = Promise.withResolvers<void>();
  readonly opts: DaemonOptions;
  /** PR approvals the user typed ("lgtm 12", or "lgtm owner/repo#12"). */
  readonly approvedPrs = new Set<string>();
  /** Planning mode of the orchestrator (saved, so a restart keeps it). */
  planning?: Planning;
  /** The work queue (`.kmalu/queue.json`). */
  queue!: WorkQueue;
  /** Daily metrics and the demand score (`.kmalu/metrics.jsonl`). */
  metrics!: MetricsTracker;
  private intakeSource!: IntakeSource;
  /** Open question ids already counted as asked. */
  private seenQuestions = new Set<string>();
  private metricsTimer?: ReturnType<typeof setInterval>;
  /** Model usage per turn (`.kmalu/usage.jsonl`). */
  usage!: UsageLog;
  /** Runs of workers and reviewers, open and closed (`.kmalu/workers.jsonl`). */
  workers!: WorkerLog;
  /** Task lists of the open runs, from their transcripts. */
  private taskLists = new TaskReader();
  /** Limit windows of the subscription logins (`.kmalu/limits.jsonl`). */
  limits!: LimitLog;
  private machine!: Machine;

  constructor(opts: DaemonOptions) {
    this.opts = opts;
    this.grants = new Grants(this, opts.grantClock, opts.grantAskMs);
    this.grants.onAsks = () => this.pushQuestions();
    this.config = opts.config;
    this.dir = kmaluDir(opts.config);
    this.socketPath = opts.socketPath ?? join(this.dir, SOCKET_NAME);
    this.owner = opts.config.workspace.owner_name;
    this.devices = new Devices(join(this.dir, "devices.json"), { log: (line) => console.error(line) });
    this.devices.onRevoke((r) => this.notice(`Phone '${r.name}' revoked`));
    this.phoneAudit = new PhoneAudit(join(this.dir, "phone-audit.jsonl"), { log: (line) => console.error(line) });
  }

  /** Resolves when the daemon has stopped (by `stop()` or a `shutdown` message). */
  get stopped() {
    return this.stoppedPromise.promise;
  }

  get shuttingDown() {
    return this.stopping || this.restarting;
  }

  // ---- start and stop ---------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const lock = holdLock(join(this.dir, "daemon.lock"));
    if (!lock) throw new DaemonLockedError(`another kmalu daemon runs for ${this.config.dir}`);
    this.lock = lock;
    try {
      await this.boot();
    } catch (e) {
      this.grants.stop();
      try {
        rmSync(this.tokenDir, { recursive: true, force: true });
      } finally {
        lock.release();
        this.lock = undefined;
      }
      throw e;
    }
    this.startPhone();
    this.startWeb();
    this.startPipe();
  }

  /** Phone sessions. They sign the handshake with the web listener's TLS key, so they need a LAN (HTTPS) page. */
  private startPhone() {
    const phone = this.config.workspace.phone;
    if (!phone.enabled) return;
    const log = this.opts.webLog ?? ((line: string) => console.error(line));
    this.phone = new PhoneHub({
      workspace: this.config.workspace.name,
      devices: this.devices,
      settings: () => ({ rp_id: phone.rp_id!, app_origins: phone.app_origins, device_days: phone.device_days }),
      tls: () => this.web?.tlsIdentity(),
      bridge: {
        open: (c) => this.onClient(c, { type: "hello", v: PROTOCOL_VERSION, client: "view" }),
        message: (c, m, from) => this.onClient(c, m, from),
        closed: (c) => this.onClosed(c),
      },
      needsPasskey: (m) => this.phonePasskeyNeed(m),
      restart: {
        status: () => {
          if (!phone.enabled || !phone.restart) return "disabled";
          if (this.stopping || this.restarting) return "busy";
          return serviceRestartCommand(this.config.workspace.name, this.opts) ? "managed" : "ready";
        },
        impact: () => ({
          agents: this.runners.size,
          busy: [...this.runners.values()].filter((r) => r.busy).length,
          tasks: this.tasks.size,
          reviews: this.host.snapshot().length,
          questions: this.questions().length,
        }),
        launch: () => this.restart(),
      },
      audit: this.phoneAudit,
      notice: (text) => this.notice(text),
      log,
    });
  }

  /** The relay pipe: phone sessions from away. */
  private startPipe() {
    const relay = this.config.workspace.relay;
    if (!relay?.pipe) return;
    const log = this.opts.webLog ?? ((line: string) => console.error(line));
    if (!this.phone) return log("kmalu pipe: [relay] pipe needs [phone] enabled. Running without the pipe.");
    if (!this.web?.tlsIdentity()) log("kmalu pipe: phone sessions need a LAN web page (HTTPS) to sign with. Set [web] listen to a LAN address.");
    try {
      this.pipe = new Pipe({
        url: relay.url!,
        token: tokenSource({ token_env: relay.pipe_token_env, token_command: relay.pipe_token_command }, this.opts.env),
        hub: this.phone,
        log,
      });
    } catch (e) {
      return log(`kmalu pipe: ${(e as Error).message}. Running without the pipe.`);
    }
    this.pipe.openItems(this.questions().length, true);
    this.pipe.start();
  }

  /** The web page. It never stops the daemon: a port it cannot open is logged and the daemon runs without it. */
  private startWeb() {
    const log = this.opts.webLog ?? ((line: string) => console.error(line));
    let plan;
    try {
      plan = listenPlan(this.config.workspace.web.listen);
    } catch (e) {
      log(`kmalu web: ${(e as Error).message}. Running without the web page.`);
      return;
    }
    if (!plan) return;
    const phone = this.config.workspace.phone;
    if (phone.enabled) {
      this.pairing = new Pairing({ config: phone, devices: this.devices, workspace: this.config.workspace.name, pipeId: () => this.pipe?.id ?? null, added: (name) => {
        this.phoneAudit.write({ device: name, session: null, route: "lan", action: "pair", outcome: "ok", passkey: true });
        this.notice(`Phone '${name}' added`);
      } });
    }
    const group = new GroupBridge({
      own: { name: this.config.workspace.name, dir: realDir(this.config.dir), machine: hostname() },
      peers: groupDirs(this.config),
      retryMs: this.opts.groupRetryMs,
      bridge: {
        open: (c) => this.onClient(c, { type: "hello", v: PROTOCOL_VERSION, client: "view" }),
        message: (c, m) => this.onClient(c, m),
        closed: (c) => this.onClosed(c),
      },
    });
    const web = new WebServer({
      plan,
      web: this.config.workspace.web,
      dir: this.dir,
      log,
      bridge: group,
      phone: this.pairing,
      phoneSessions: () => this.phone,
      info: () => ({
        workspace: this.config.workspace.name,
        profile: this.config.workspace.name,
        owner: this.owner,
        machine: hostname(),
        version: this.version,
        pid: process.pid,
        workspaces: group.members(),
      }),
    });
    if (web.start()) this.web = web;
  }

  private async boot() {
    rmSync(this.tokenDir, { recursive: true, force: true }); // left over from a daemon that died
    const log = new HashLog(join(this.dir, "messages.jsonl"));
    this.router = new Router(this.config, { state: new FileState(statePath(this.config.dir)), log: (r) => this.logSwitch(r) });
    this.bus = new Bus({
      log,
      orchestratorId: ORCH,
      onUrgent: (id) => void this.runners.get(id)?.interrupt(),
      onEvent: (e) => this.onBus(e),
      onChange: () => {
        this.save();
        this.pushQuestions();
      },
    });
    const relayConfig = this.config.workspace.relay;
    this.relay = relayConfig ? startRelay({ bus: this.bus, config: relayConfig, profile: this.config.workspace.name, queueFile: join(this.dir, "relay-queue.json"), log: (line) => this.notice(line) }) : null;
    (this as { guard: OutwardGuard }).guard = new OutwardGuard(this.bus, this.config.workspace.guards.outward_actions);
    this.opts.herd?.setNotice?.((text) => this.notice(text));
    this.host = new DaemonHost(this, this.opts.exec ?? realExec, this.opts.herd ?? null);
    this.queue = new WorkQueue({
      file: join(this.dir, "queue.json"),
      projects: () => Object.keys(this.config.workspace.projects),
      onChange: (items) => {
        this.pushQueue(items);
        this.metrics?.changed();
      },
      onEvent: (kind, item) => this.metrics?.count(item.project, kind),
    });
    try {
      this.queue.load();
    } catch (e) {
      // A broken queue file never stops the daemon: it is kept aside and the queue starts empty.
      const bad = join(this.dir, `queue.json.bad-${Date.now()}`);
      renameSync(join(this.dir, "queue.json"), bad);
      console.error(`kmalu daemon: ${(e as Error).message}. Kept it as ${bad}; the work queue starts empty.`);
    }
    this.scriptTools = this.loadScriptTools();
    this.makeIntake();
    this.metrics = new MetricsTracker({
      file: join(this.dir, "metrics.jsonl"),
      input: () => ({
        projects: Object.keys(this.config.workspace.projects),
        intake: this.intake.state.items,
        queue: this.queue.list(),
        questions: this.questions().map((q) => ({ project: this.agentProject(q.from) })),
      }),
      push: (metrics) => {
        if (!this.loaded) return;
        for (const c of this.views()) c.send({ type: "metrics", metrics });
      },
      now: this.opts.metricsNow,
      later: this.opts.metricsLater,
      log: (line) => console.error(line),
    });
    this.metrics.load();
    this.usage = new UsageLog(join(this.dir, "usage.jsonl"), this.opts.metricsNow, (line) => console.error(line));
    try {
      this.usage.prune();
    } catch (e) {
      console.error(`kmalu daemon: usage log: ${(e as Error).message}`);
    }
    this.workers = new WorkerLog(join(this.dir, "workers.jsonl"), this.opts.metricsNow, (line) => console.error(line));
    try {
      this.workers.load();
    } catch (e) {
      console.error(`kmalu daemon: worker log: ${(e as Error).message}`);
    }
    this.limits = new LimitLog(join(this.dir, "limits.jsonl"), this.opts.metricsNow, (line) => console.error(line));
    try {
      this.limits.load();
    } catch (e) {
      console.error(`kmalu daemon: limit log: ${(e as Error).message}`);
    }
    this.machine = new Machine(this.opts.machineReader ?? systemReader(this.config.dir));

    const saved = this.loadState();
    if (!saved.agents.some((a) => a.id === ORCH)) {
      saved.agents.unshift({ id: ORCH, role: "orchestrator", cwd: this.config.dir, assignment: { chain: "orchestrator" } });
    }
    for (const pr of saved.approvedPrs) this.approvedPrs.add(pr);
    this.planning = saved.planning;
    const reviewMembers = new Map((saved.reviews ?? []).flatMap((r) => Object.entries(r.reviewers)));
    for (const a of saved.agents) {
      if (a.role === "reviewer") {
        const reviewer = reviewMembers.get(a.id);
        if (!reviewer || reviewer.result || reviewer.error) continue;
      }
      if (a.task) {
        if (a.task.id !== a.id || a.role !== "worker") throw Error(`invalid saved task association in ${this.statePath}`);
        this.tasks.set(a.id, a.task);
      }
      this.addAgent({ id: a.id, role: a.role, cwd: a.cwd, assignment: a.assignment, session: a.session, task: a.task, escalated: a.escalated, refused: a.refused });
    }
    const entries = log.read();
    this.bus.restore(entries);
    for (const [id, msgs] of Object.entries(saved.queues)) if (this.bus.has(id)) this.bus.restoreQueue(id, msgs);

    this.grants.restore(entries);
    this.grants.sweep();
    this.server = new SocketServer(this.socketPath, { message: (c, m) => this.onClient(c, m), closed: (c) => this.onClosed(c) });
    this.server.start();

    // Agents that died in the middle of a turn are told to carry on. One that waits on an ask gets the answer instead.
    const waiting = new Set(this.bus.openAsks().map((a) => a.from));
    for (const r of this.runners.values()) {
      if (r.role === "reviewer") continue;
      const last = r.store.read().at(-1);
      if (last && last.type !== "turn_end" && last.type !== "model_switch" && !waiting.has(r.id)) {
        this.bus.notice(r.id, "kmalu restarted while your turn ran. Check where you stopped and carry on.");
      }
    }
    this.host.restoreRuns(saved.reviews ?? []);
    this.host.restoreReviews(saved.reviews ?? []);
    for (const a of saved.agents.filter((x) => x.role === "reviewer" && !reviewMembers.has(x.id))) {
      this.bus.notice(ORCH, `kmalu restarted during a review; reviewer ${a.id} was stopped. Run review_run again if you need it.`);
    }
    for (const r of this.runners.values()) if (this.bus.pendingCount(r.id)) r.kick();
    this.loaded = true;
    this.save();
    // Questions open at start were counted before the restart.
    this.seenQuestions = new Set(this.questions().map((q) => q.id));
    this.metrics.changed();
    // A new day gets its line even when nothing changes.
    this.metricsTimer = setInterval(() => this.metrics.changed(), 10 * 60_000);

    if (this.opts.healthAtStart !== false) void this.checkHealth();
    const every = this.opts.healthIntervalMs ?? this.config.workspace.daemon.health_minutes * 60_000;
    if (every > 0) this.healthTimer = setInterval(() => void this.checkHealth(), every);
    const retry = this.opts.retryFailedMs ?? 60_000;
    if (retry > 0) this.retryTimer = setInterval(() => this.retryFailed(), retry);
    this.intake.start();
    this.machine.start();
  }

  // ---- intake -----------------------------------------------------------------------------------------------------

  /** Made before the socket opens (so `status` has it), started at the end of boot. */
  private makeIntake() {
    const exec = this.opts.exec ?? realExec;
    this.intakeSource = this.opts.intakeSource ?? ghSource(exec, this.config.dir);
    this.intake = new Intake({
      config: this.config,
      file: join(this.dir, "projects.json"),
      source: this.intakeSource,
      exec,
      intervalMs: this.opts.intakeIntervalMs,
      onChange: (intake) => {
        for (const c of this.views()) c.send({ type: "intake", intake });
        this.metrics.changed();
      },
      afterPoll: () => this.checkReviews(),
      log: (line) => console.error(line),
    });
  }

  /**
   * Queue items in review with a PR: one GraphQL query for all their PR states. MERGED: the item is done (and counts as
   * merged). CLOSED: dropped.
   */
  async checkReviews(): Promise<void> {
    const items = this.queue.list({ state: "review" }).filter((i) => i.pr);
    if (!items.length) return;
    const states = await prStates(this.intakeSource, items.map((i) => ({ repo: i.pr!.repo, number: i.pr!.number })));
    if (this.stopping) return;
    items.forEach((item, n) => {
      const s = states[n]?.state;
      if (s !== "MERGED" && s !== "CLOSED") return;
      // The item may have moved while the query ran.
      const now = this.queue.get(item.id);
      if (now?.state !== "review" || now.pr?.url !== item.pr!.url) return;
      this.queue.move(item.id, { state: s === "MERGED" ? "done" : "dropped" });
      if (s === "MERGED") this.metrics.count(item.project, "merged");
    });
  }

  /** The project of an agent's task; "" for the orchestrator and agents without a task. */
  agentProject(id: string): string {
    return this.tasks.get(id)?.project ?? "";
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopped;
    this.stopping = true;
    this.updateController.abort();
    this.grants.stop();
    for (const cancel of this.confirmations.values()) cancel();
    clearInterval(this.healthTimer);
    clearInterval(this.retryTimer);
    clearInterval(this.metricsTimer);
    this.intake?.stop();
    this.machine?.stop();
    this.metrics?.stop();
    try {
      const reviewsStopped = this.host?.stopAll();
      this.save();
      await Promise.all([...this.runners.values()].map((r) => r.stop()));
      await reviewsStopped;
      rmSync(this.tokenDir, { recursive: true, force: true });
      await this.relay?.stop().catch(() => {});
      this.save();
    } finally {
      // Release the socket and the lock even when a step failed, so a replacement is not left waiting.
      this.pipe?.stop();
      this.phone?.stop();
      await this.web?.stop();
      this.web = undefined;
      this.server?.stop();
      this.lock?.release();
      this.stoppedPromise.resolve();
    }
  }

  private restartProjectError(projects: Config["workspace"]["projects"]) {
    if (retargetsApproval(this.approvedPrs, this.config.workspace.projects, projects)) return PENDING_APPROVAL;
    for (const { project } of this.tasks.values()) {
      if (!Object.hasOwn(projects, project)) return `Cannot restart. Restore projects.${project} in kmalu.toml or close its tasks first.`;
    }
  }

  /** Check the replacement's project registry on the final idle check before handoff. */
  idleForUpdate(projects?: Config["workspace"]["projects"]): boolean {
    if (this.shuttingDown || this.reloading || this.host.launchingTask || this.host.closingTask ||
        this.calls.size || this.permissions.size || this.confirmations.size ||
        this.phone?.busy || this.pairing?.busy || this.host.snapshot().length || this.bus.openQuestions().length) return false;
    if (projects && this.restartProjectError(projects)) return false;
    for (const ask of this.bus.openAsks()) {
      // The bus retains unanswered asks across task closure, even if a different task later reuses its id.
      if (this.runners.has(ask.from) && ask.at >= (this.tasks.get(ask.from)?.at ?? "")) return false;
    }
    for (const r of this.runners.values()) {
      if (r.busy || r.pending || this.bus.pendingCount(r.id) || this.bus.state(r.id) !== "idle") return false;
    }
    return true;
  }

  /** No await or delayed shutdown between the last idle check and closing admission to new work. */
  restartForUpdate(service: boolean): boolean {
    if (!this.config.workspace.daemon.auto_update || !this.idleForUpdate()) return false;
    this.save();
    if (service) this.exitCode = 75;
    else {
      const cmd = daemonCommand(this.config.dir, true);
      if (this.opts.launch) this.opts.launch(cmd, this.config.dir);
      else this.replacement = launchVerified(cmd, this.config.dir);
    }
    this.updating = true;
    this.phone?.beginRestart();
    this.restarting = true;
    this.restartApproved = false;
    void this.stop().catch(() => console.error("kmalu update: shutdown failed, check daemon state"));
    return true;
  }

  /**
   * Start a replacement daemon, then stop this one (state saved, agents stopped, lock and socket released). The
   * replacement waits for the lock, then restores agents, tasks, open asks and reviews from the saved state.
   * Throws, and keeps running, when the replacement cannot be launched.
   */
  restart(): void {
    if (this.stopping || this.restarting) throw new Error("the daemon is already stopping or restarting");
    const managed = serviceRestartCommand(this.config.workspace.name, { env: this.opts.env, platform: this.opts.platform, cgroup: this.opts.cgroup });
    if (managed) throw new Error(`this daemon runs under kmalu service, which would not keep a replacement. Run: ${managed}`);
    const cmd = daemonCommand(this.config.dir, true);
    (this.opts.launch ?? launchDetached)(cmd, this.config.dir);
    this.restarting = true;
    this.restartApproved = false;
    // A short delay lets the caller's answer (a tool result or `ok`) leave the socket first.
    setTimeout(() => void this.stop().catch((e) => console.error(`kmalu daemon: stop failed: ${(e as Error).message}`)), 50);
  }

  // ---- agents -----------------------------------------------------------------------------------------------------

  systemPrompt(role: Role): string {
    if (role === "orchestrator") {
      const path = expandPath(this.config.workspace.prompt, this.config.dir);
      const prompt = existsSync(path) ? fill(readFileSync(path, "utf8"), this.owner) : "";
      const parts = [prompt.trimEnd()];
      if (this.config.workspace.orchestrator.access === "full") parts.push(ORCHESTRATOR_FULL_LINE);
      parts.push(fill(ORCHESTRATOR_QUEUE, this.owner), fill(ORCHESTRATOR_QUESTIONS, this.owner));
      if (this.planning) parts.push(planningPrompt(this.planning.topic, this.planning.file, this.owner));
      return parts.length === 1 ? prompt : parts.filter(Boolean).join("\n\n");
    }
    try {
      const path = resolvePromptPath(this.config, role);
      if (path !== undefined) return fill(readFileSync(path, "utf8"), this.owner);
    } catch {
      // An unavailable or unsafe override cannot replace the built-in prompt.
    }
    return fill(role === "worker" ? WORKER_PROMPT : REVIEWER_PROMPT, this.owner);
  }

  addAgent(a: { id: string; role: Role; cwd: string; assignment: Assignment; session?: SavedAgent["session"]; task?: TaskRec; escalated?: boolean; systemPrompt?: string; refused?: SavedRefusals }): AgentRunner {
    if (this.runners.has(a.id)) throw new Error(`agent ${a.id} exists already`);
    this.bus.register({ id: a.id, role: a.role, task: a.task?.brief.split("\n")[0]?.slice(0, 120), branch: a.task?.branch || undefined });
    // A new agent is a new task: no content refusals. Only a restart brings saved ones back.
    this.router.remove(a.id);
    this.router.assign(a.id, a.assignment);
    if (a.refused) this.router.restoreRefusals(a.id, a.refused);
    const { sandbox, hosts, go } = this.config.workspace.workers;
    const goCache = go && a.role === "worker" && a.task && !a.task.readOnly ? {
      root: join(this.config.dir, ".kmalu-go-cache"),
      instance: a.task.goCacheId ??= crypto.randomUUID(),
      controls: this.grants.controls,
    } : undefined;
    const runner = new AgentRunner(
      {
        id: a.id, role: a.role, cwd: a.cwd, systemPrompt: a.systemPrompt ?? this.systemPrompt(a.role), assignment: a.assignment,
        sessionsDir: join(this.dir, "sessions"), session: a.session,
        grants: a.task && a.role === "worker" ? () => this.grants.current(a.task!) : undefined,
        // A read-only task (also restored on resume) carries readOnly into every backend it starts or switches to.
        access: a.role === "worker"
          ? {
              ...workerAccess(a.cwd), sandbox, hosts,
              ...(a.task?.readOnly ? { readOnly: true } : {}),
              ...(goCache ? { goCache } : {}),
            }
          : a.role === "orchestrator" && this.config.workspace.orchestrator.access === "full"
            ? { fullAccess: true, ...(this.config.workspace.orchestrator.connectors ? { connectors: true } : {}) }
            : {},
      },
      this.runnerHost,
    );
    runner.escalated = !!a.escalated;
    if (a.role === "orchestrator" && this.planning) runner.mode = "planning";
    this.runners.set(a.id, runner);
    this.tokens.set(crypto.randomUUID().replaceAll("-", ""), a.id);
    const guard = this.guard;
    const defs = buildTools({
      role: a.role, agentId: a.id, bus: this.bus, host: this.host, scriptTools: this.scriptTools, guard, ownerName: this.owner,
      task: a.task ? { workspace: this.config.dir, readOnly: a.task.readOnly } : undefined,
    });
    this.tools.set(a.id, new Map(defs.map((t) => [t.name, t])));
    this.save();
    this.pushAgents();
    return runner;
  }

  async removeAgent(id: string): Promise<void> {
    const task = this.tasks.get(id);
    if (task) this.grants.close(task);
    const r = this.runners.get(id);
    if (!r) return;
    const outcome = this.host.runOutcome(id);
    this.runners.delete(id);
    await r.stop();
    // After the stop: the turn that ran until now belongs to the run.
    this.workers.close(id, { outcome, ...(task?.pr ? { pr: task.pr } : {}) });
    this.router.remove(id);
    for (const [t, a] of this.tokens) if (a === id) this.tokens.delete(t);
    rmSync(this.tokenFile(id), { force: true });
    this.lastActivity.delete(id);
    this.tools.delete(id);
    if (this.bus.has(id)) this.bus.unregister(id);
    this.save();
    this.pushAgents();
  }

  private get runnerHost(): RunnerHost {
    return {
      bus: this.bus,
      shuttingDown: () => this.shuttingDown,
      router: this.router,
      backend: (spec, role, access) => (this.opts.backend ?? defaultBackend)(spec, role, access),
      mcp: (id) => this.mcpSpec(id),
      clearMcp: (id) => rmSync(this.tokenFile(id), { force: true }),
      emit: (id, e) => this.emitAgent(id, e),
      notice: (text) => this.notice(text),
      save: () => this.save(),
      stuck: (r) => this.coveredEscalation(r),
      failed: (r, why) => {
        this.bus.setState(r.id, "failed", why);
        this.notice(`kmalu: ${r.id} failed: ${why}`);
        if (r.role !== "orchestrator") this.bus.notice(ORCH, `Agent ${r.id} has no model left and stopped: ${why}`);
        this.host.agentFailed(r.id);
      },
      toolTimeoutMs: this.opts.toolTimeoutMs ?? this.config.workspace.daemon.tool_timeout_minutes * 60_000,
      retry: this.opts.retry,
      askPermission: (r, e) => this.askPermission(r.id, e.tool, e.input, e.reason),
      dropPermissions: (id) => this.dropPermissions(id),
      usage: (r, turn) => this.logUsage({ agent: r.id, role: r.role, work: r.assignment.chain,
        project: this.tasks.get(r.id)?.project ?? r.assignment.project ?? "" }, turn),
      summarizer: (r) => {
        const project = this.tasks.get(r.id)?.project ?? r.assignment.project;
        const key = project ?? "";
        let s = this.summarizers.get(key);
        if (!s) {
          s = new ModelSummarizer({
            config: this.config, makeBackend: (spec) => (this.opts.backend ?? defaultBackend)(spec, "reviewer"), project, retry: this.opts.retry,
            // A summary is a model call too: it goes to the usage log under the agent whose transcript it shortens.
            onUsage: (agent, turn) => {
              try {
                this.logUsage({ agent, role: this.runners.get(agent)?.role ?? "worker", work: "summary", project: key }, turn);
              } catch (e) {
                console.error(`kmalu daemon: usage log: ${(e as Error).message}`);
              }
            },
          });
          this.summarizers.set(key, s);
        }
        return s;
      },
    };
  }

  mcpSpec(agentId: string): McpServerSpec {
    const token = [...this.tokens].find(([, a]) => a === agentId)?.[0];
    if (!token) throw new Error(`no token for ${agentId}`);
    // The token goes in a private file, not in the env: backends put the MCP env into process arguments.
    const file = this.tokenFile(agentId);
    mkdirSync(this.tokenDir, { recursive: true, mode: 0o700 });
    if (!existsSync(file)) {
      writeFileSync(file, token, { mode: 0o600, flag: "wx" });
      chmodSync(file, 0o600);
    }
    return { name: "kmalu", command: this.opts.toolCommand ?? selfCommand("tools"), env: { [SOCKET_ENV]: this.socketPath, [TOKEN_FILE_ENV]: file } };
  }

  private get tokenDir() {
    return join(this.dir, "tokens");
  }

  /** One line in the usage log for a finished model turn. */
  private logUsage(
    who: { agent: string; role: Role; work: string; project: string },
    turn: { spec: ModelSpec; usage?: TurnUsage; stop: "done" | "interrupted" | "error"; ms: number; limits?: LimitReading[] },
  ) {
    const { spec, usage } = turn;
    if (spec.auth.kind === "login") this.limits.add(spec, turn.limits);
    const cost = turnCost(usage, spec.model, this.config.models.roster[spec.key]?.price);
    this.usage.append({
      t: new Date().toISOString(), ...who,
      backend: spec.backend, provider: spec.provider, key: spec.key, model: spec.model, auth: spec.auth.kind,
      ...(usage ? { input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cacheReadTokens,
        cacheWrite: usage.cacheWriteTokens, reasoning: usage.reasoningTokens } : {}),
      ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}), costSource: cost.source, ms: turn.ms, stop: turn.stop,
    });
  }

  private tokenFile(agentId: string) {
    return join(this.tokenDir, `agent-${encodeURIComponent(agentId)}`);
  }

  /**
   * Covered escalation: a stuck worker on a covered model (GLM, DeepSeek Flash), with every OpenAI and Anthropic model
   * of its chain out, moves to the covered model (Grok high) before it gives up. Once per agent. Tells the orchestrator.
   */
  coveredEscalation(r: AgentRunner): boolean {
    const ce = this.config.models.covered_escalation;
    if (!ce || r.role !== "worker" || r.escalated) return false;
    const key = r.model?.key ?? this.lastModel(r);
    if (!key || !ce.from.includes(key)) return false;
    const vendors = this.router.candidates(r.assignment).filter((c) => c.spec.provider === "openai" || c.spec.provider === "anthropic");
    if (vendors.some((c) => !this.router.blocked(c, r.id))) return false;
    const to: Assignment = { ...r.assignment, model: ce.to };
    const pick = this.router.pick(to, r.id);
    if (!pick) return false;
    r.escalated = true;
    r.assignment = to;
    this.router.assign(r.id, to);
    const text = `kmalu: ${r.id} is stuck on ${this.config.models.roster[key]?.name ?? key} and the OpenAI and Anthropic models are out; moved to ${pick.name}${pick.spec.effort ? ` (${pick.spec.effort})` : ""}`;
    this.notice(text);
    this.bus.notice(ORCH, text);
    this.save();
    return true;
  }

  // ---- planning mode ----------------------------------------------------------------------------------------------

  /**
   * plan_start: the orchestrator moves to the "plan" chain (the orchestrator chain is the fallback, so it never runs
   * out of models), with the planning section in its prompt. It keeps every orchestrator tool. The switch happens at
   * its next turn edge; kmalu queues a turn so the planning model opens the planning.
   */
  planStart(topic: string, file?: string, by?: "user"): string {
    if (this.shuttingDown) throw new BusError("Daemon restarting or stopping. Planning mode unchanged.");
    topic = topic.trim();
    if (!topic || topic.length > 200 || /[\r\n]/.test(topic)) throw new BusError("The topic must be one line of 1 to 200 characters.");
    if (this.planning) throw new BusError(`Planning mode is on already for: ${this.planning.topic}. ${by ? "End it first" : "Call plan_done first"}.`);
    const r = this.runners.get(ORCH);
    if (!r) throw new BusError("no orchestrator");
    const day = new Date().toISOString().slice(0, 10);
    const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "plan";
    const path = checkPlanPath(file ?? `${this.config.workspace.orchestrator.plans.replace(/\/+$/, "")}/${day}-${slug}.md`);
    const exists = existsSync(join(this.config.dir, path));
    const to: Assignment = { chain: "plan", fallback: r.assignment.chain };
    const next = this.router.pick(to);
    this.planning = { topic, file: path, since: new Date().toISOString(), before: r.assignment };
    r.assignment = to;
    this.router.assign(ORCH, to, "planning");
    r.mode = "planning";
    r.systemPrompt = this.systemPrompt("orchestrator");
    this.emitAgent(ORCH, { type: "model", model: r.model ?? null });
    this.planningNotice(`kmalu: planning mode on: ${topic} (plan file ${path})`);
    this.save();
    this.pushAgents();
    this.pushPlanning();
    const read = exists ? ` The plan file exists already: read it with workspace_read and go on from it.` : "";
    const who = by ? ` (${this.owner} started it)` : "";
    r.input(`kmalu: planning mode is on${who}. Topic: ${topic}. Plan file: ${path}.${read} Plan with ${this.owner} now: say in short what you understood, then ask your first questions.`, "kmalu");
    return `Planning mode is on for: ${topic}. Plan file: ${path}${exists ? " (exists)" : " (new)"}. From your next turn you run on ${next?.name ?? "the planning model"}, which opens the planning. End this turn now with one short line to ${this.owner}.`;
  }

  /** Shown in the views and kept in the message log. */
  private planningNotice(text: string) {
    this.notice(text);
    this.bus.log.append({ at: new Date().toISOString(), kind: "event", from: "kmalu", to: ORCH, text, meta: { kind: "planning" } });
  }

  /** plan_save: write the whole plan to the plan file. */
  planSave(text: string): string {
    if (!this.planning) throw new BusError("Planning mode is off. Use plan_start first.");
    const n = writeWorkspaceMarkdown(this.config.dir, this.planning.file, text);
    return `saved ${this.planning.file} (${n} bytes)`;
  }

  /**
   * plan_done: back to the assignment from before planning and the normal prompt, from the next turn edge. `by` the
   * user: the orchestrator gets an input to start the work for the plan (or, with `force`, that the plan is dropped).
   */
  planDone(force = false, by?: "user"): string {
    if (this.shuttingDown) throw new BusError("Daemon restarting or stopping. Planning mode unchanged.");
    const p = this.planning;
    if (!p) throw new BusError("Planning mode is off.");
    const saved = existsSync(join(this.config.dir, p.file));
    if (!saved && !force) {
      throw new BusError(by
        ? `The plan file ${p.file} is not saved yet. Ask the orchestrator to save the plan, or drop the plan.`
        : `The plan file ${p.file} does not exist. Save the plan with plan_save first, or call plan_done with force: true to drop it.`);
    }
    const r = this.runners.get(ORCH)!;
    this.planning = undefined;
    r.assignment = p.before;
    this.router.assign(ORCH, p.before, "planning_done");
    r.mode = undefined;
    r.systemPrompt = this.systemPrompt("orchestrator");
    this.emitAgent(ORCH, { type: "model", model: r.model ?? null });
    this.planningNotice(`kmalu: planning mode off: ${p.topic}`);
    this.save();
    this.pushAgents();
    this.pushPlanning();
    if (by) {
      r.input(force
        ? `kmalu: ${this.owner} dropped the plan for: ${p.topic}. Planning mode is off. Do not start work for this plan.`
        : `kmalu: ${this.owner} ended planning mode for: ${p.topic}. Start the work for the plan now with task_start, with "${p.file}" in attach.`, "kmalu");
      return force ? "Planning mode is off. The plan was dropped." : "Planning mode is off. The orchestrator starts the work.";
    }
    return saved
      ? `Planning mode is off. This turn still runs on the planning model; from your next turn you run on the orchestrator model. Start the work for the plan now with task_start, with "${p.file}" in attach.`
      : "Planning mode is off. No plan was saved.";
  }

  private lastModel(r: AgentRunner): string | undefined {
    const sw = r.store.read().filter((e) => e.type === "model_switch").at(-1);
    if (sw?.type === "model_switch") return sw.from ?? undefined;
    return r.session?.target.split("@")[0];
  }

  /**
   * User text for an agent. With `replace`, the waiting input `id` gets the text; if it already ran, it is new input.
   * Text from a phone that would approve something (`noteApprovals`) needs a passkey; one that would approve a
   * restart is refused (PhoneRefusal).
   */
  userInput(agent: string, text: string, id?: string, replace = false, source?: UserSource): Promise<string> | void {
    if (this.shuttingDown) throw new Error("Daemon restarting or stopping. Input was not sent.");
    const r = this.runners.get(agent);
    if (!r) throw new Error(`unknown agent ${agent}`);
    if (r.role === "orchestrator") {
      if (source) this.checkPhoneText(text, false, source);
      const command = !replace && chatCommand(text);
      if (command) {
        if (source && command === "restart") throw new PhoneRefusal(NO_RESTART);
        this.restartApproved = false;
        return this.runCommand(command);
      }
      this.noteApprovals(text, source);
    }
    if (replace && id && r.replace(id, text)) return;
    r.input(text, "user", id);
  }

  private async runCommand(command: NonNullable<ReturnType<typeof chatCommand>>): Promise<string> {
    switch (command) {
      case "help":
        return "/version shows the running daemon. /reload updates projects. /restart saves and restarts from terminal or web. /help lists commands.";
      case "version": {
        const spec = this.router.current(ORCH)?.spec;
        return this.version + (spec ? ` · orchestrator ${spec.backend} / ${spec.model}` : "");
      }
      case "restart":
        // A replacement cannot boot with invalid TOML. Do not stop a working daemon in that case.
        try {
          const disk = await readChatConfig(this.config.dir);
          const error = this.restartProjectError(disk.workspace.projects);
          if (error) return error;
        } catch {
          return "Cannot restart. Check kmalu.toml with kmalu check.";
        }
        if (this.shuttingDown) return "Daemon already stopping or restarting.";
        if (this.host.launchingTask) return "Cannot restart while a task is starting. Retry after it starts.";
        if (this.host.closingTask) return "Cannot restart while a task is closing. Retry after it closes.";
        if ([...this.runners.values()].some((r) => r.hasUnsavedInput)) {
          return "Cannot restart while an agent has queued input. Retry after the waiting messages run.";
        }
        try {
          this.restart();
          return "Restarting kmalu. Saving state and reconnecting.";
        } catch {
          // A failed executable probe can include arbitrary stderr. Only show the trusted service command.
          const managed = serviceRestartCommand(this.config.workspace.name, this.opts);
          return managed ? `Service-managed daemon. Run ${managed}` : "Cannot restart. Check the installed kmalu and daemon status.";
        }
      case "reload": {
        if (this.reloading) return "A reload is already in progress.";
        this.reloading = true;
        let plan;
        try {
          plan = await prepareReload(this.config, this.opts.exec ?? realExec, (name) => this.router.route(name), this.intake.projects);
        } catch {
          return "Reload failed. Active configuration unchanged. Check kmalu.toml and project folders with kmalu check.";
        } finally {
          this.reloading = false;
        }
        if (this.shuttingDown) return "Daemon stopping. No changes applied.";
        // An approval may have arrived while repository discovery was in flight.
        if (retargetsApproval(this.approvedPrs, this.config.workspace.projects, plan.projects)) return PENDING_APPROVAL;
        // The host, router, queue and metrics all read this same registry.
        this.intake.setProjects(plan.repos, plan.retained);
        this.config.workspace.projects = plan.projects;
        this.metrics.changed();
        const status = this.statusMessage();
        for (const c of this.views()) c.send(status);
        return plan.result;
      }
    }
  }

  // Permission prompts from a CLI (a tool that needs approval). They show as questions and never reach the bus: the
  // answer goes back to the waiting tool call, not to the orchestrator as a message.
  private permissions = new Map<string, { agent: string; at: string; text: string; options: string[]; approval?: { tool: string; input: string }; answer: (text: string) => void; cancel: () => void }>();

  private askPermission(agent: string, tool: string, input: unknown, reason?: string) {
    return new Promise<PermissionAnswer>((resolve) => {
      const at = new Date().toISOString();
      const asked = askUserQuestion(tool, input);
      if (asked) {
        // Claude's own question tool: each question shows with its options; the picks go back in the tool input.
        const answers: Record<string, string> = {};
        const ids: string[] = [];
        const cancel = () => {
          for (const id of ids) this.permissions.delete(id);
          resolve({ allow: false, message: "The turn ended before the user answered." });
        };
        for (const q of asked.questions) {
          const id = `perm-${crypto.randomUUID()}`;
          ids.push(id);
          this.permissions.set(id, { agent, at, text: q.text, options: q.shown, cancel, answer: (text) => {
            answers[q.question] = q.pick(text);
            if (Object.keys(answers).length < asked.questions.length) return;
            resolve({ allow: true, input: { ...(input as object), answers } });
          } });
        }
        this.pushQuestions();
        return;
      }
      const id = `perm-${crypto.randomUUID()}`;
      let shown = JSON.stringify(input, null, 2) ?? "";
      if (shown.length > 4000) shown = `${shown.slice(0, 4000)}…`;
      const text = `Allow ${agent} to run "${tool}"?${reason ? `\n${reason}` : ""}\nInput: ${shown}`;
      this.permissions.set(id, { agent, at, text, options: ["yes", "no"], approval: { tool, input: shown },
        cancel: () => resolve({ allow: false, message: "The turn ended before the user answered." }),
        answer: (text) => {
          const allow = /^(1|yes|y)$/.test(text.trim().toLowerCase());
          const reason = denyReason(text);
          resolve(allow ? { allow } : { allow, message: reason ? `The user said no: ${reason}` : "The user said no." });
        } });
      this.notice(`kmalu: ${agent} waits for your approval to run ${tool}`);
      this.pushQuestions();
    });
  }

  private dropPermissions(agent: string) {
    const cancels = new Set<() => void>();
    for (const [id, p] of this.permissions) {
      if (p.agent !== agent) continue;
      this.permissions.delete(id);
      cancels.add(p.cancel);
    }
    for (const cancel of cancels) cancel();
    if (cancels.size) this.pushQuestions();
  }

  /** The user answered an open question. From a phone, an approval or approval text needs a passkey (PhoneRefusal). */
  userReply(re: string, text: string, source?: UserSource) {
    if (this.shuttingDown) throw new Error("Daemon restarting or stopping. Reply was not sent.");
    if (source) this.checkPhoneText(text, this.isApproval(re), source);
    const answer = text.trim().toLowerCase();
    const grant = this.grants.asks.get(re);
    if (grant) {
      // A worker's grant request: only this reply, from a human client, applies it. The orchestrator gets a notice.
      this.metrics.questionAnswered(this.agentProject(grant.task.id), Date.now() - Date.parse(grant.at));
      try {
        this.notice(`kmalu: ${this.grants.answer(re, /^(1|yes|y)$/.test(answer), denyReason(text))}`);
      } catch (e) {
        this.notice(`kmalu: grant request refused: ${(e as Error).message}`);
        throw e;
      } finally {
        this.pushQuestions();
      }
      return;
    }
    const perm = this.permissions.get(re);
    const asked = perm ?? this.bus.openQuestions().find((q) => q.id === re);
    if (asked) this.metrics.questionAnswered(this.agentProject("agent" in asked ? asked.agent : asked.from), Date.now() - Date.parse(asked.at));
    if (perm) {
      this.permissions.delete(re);
      perm.answer(text);
      this.pushQuestions();
      return;
    }
    if (this.guard.mode === "ask" && /^(1|yes|y)$/.test(answer) && this.guard.approve(re)) {
      // fall through: the orchestrator also gets the reply
    } else if (this.guard.mode === "ask" && /^(2|no|n)$/.test(answer)) {
      this.guard.deny(re);
    }
    this.noteApprovals(text, source);
    this.bus.post({ type: "user_reply", from: USER, to: ORCH, text, re });
    this.pushQuestions();
  }

  /**
   * "lgtm 12" or "lgtm owner/repo#12" from the user approves that PR for the `lgtm` tool. "restart" approves a daemon
   * restart, but never from a phone.
   */
  private noteApprovals(text: string, source?: UserSource) {
    this.restartApproved = !source && RESTART_REQUEST.test(text);
    for (const pr of lgtmPrs(text)) this.approvedPrs.add(pr);
    this.save();
  }

  /** Is this open question an approval (a tool permission or an outward-action ask)? */
  private isApproval(id: string): boolean {
    return this.questions().some((q) => q.id === id && q.kind === "approval");
  }

  /** Phone text: restart approvals are refused; other approvals need a passkey over the text (docs/phone.md). */
  private checkPhoneText(text: string, approval: boolean, source: UserSource) {
    if (RESTART_REQUEST.test(text)) throw new PhoneRefusal(NO_RESTART);
    if ((approval || lgtmPrs(text).length > 0) && !source.passkey) throw new PhoneRefusal("approval_needs_passkey");
  }

  /** For the phone hub: does this phone message need a passkey, and over what (contract section 9)? */
  private phonePasskeyNeed(m: Record<string, unknown>): PasskeyNeed | null {
    if (typeof m.text !== "string" || RESTART_REQUEST.test(m.text)) return null;
    if (m.type === "user_reply" && typeof m.re === "string") {
      return this.isApproval(m.re) || lgtmPrs(m.text).length ? { id: m.re, text: m.text, re: m.re } : null;
    }
    if (m.type === "input" && typeof m.agent === "string") {
      const r = this.runners.get(this.resolveAgent(m.agent));
      const re = typeof m.id === "string" ? m.id : "input";
      return r?.role === "orchestrator" && lgtmPrs(m.text).length ? { id: "input", text: m.text, re } : null;
    }
    return null;
  }

  /** Failed agents whose chain has a usable model again run their held input. */
  retryFailed() {
    for (const r of this.runners.values()) {
      if (this.bus.state(r.id) !== "failed") continue;
      try {
        if (this.router.pick(r.assignment, r.id)) r.retry();
      } catch {
        // unknown project after a config change: leave it failed
      }
    }
  }

  // ---- health -----------------------------------------------------------------------------------------------------

  /** The models of every chain, grouped by backend, provider and kind of login. */
  private backendGroups(): ModelSpec[][] {
    const groups = new Map<string, ModelSpec[]>();
    const seen = new Set<string>();
    for (const chain of Object.keys(this.config.models.chains) as (keyof Config["models"]["chains"])[]) {
      for (const c of this.router.candidates({ chain })) {
        const id = `${c.spec.key}@${c.spec.provider}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const g = `${c.spec.backend}/${c.spec.provider}/${c.spec.auth.kind}`;
        groups.set(g, [...(groups.get(g) ?? []), c.spec]);
      }
    }
    return [...groups.values()];
  }

  /** The subscription logins of the workspace. */
  private subscriptions(): Login[] {
    return this.backendGroups().flatMap(([s]) => (s!.auth.kind === "login" ? [{ backend: s!.backend, provider: s!.provider }] : []));
  }

  /** Check each backend once (installed, logged in, quota) and tell the router. */
  async checkHealth(): Promise<void> {
    await Promise.all(
      this.backendGroups().map(async (specs) => {
        let h: Health;
        try {
          h = await (this.opts.backend ?? defaultBackend)(specs[0]!, "worker").health();
        } catch (e) {
          h = { ok: false, reason: "crash", detail: (e as Error).message } satisfies Health;
        }
        const first = specs[0]!;
        if (first.auth.kind === "login") this.limits.add(first, h.limits);
        this.health.set(`${first.backend}/${first.provider}`, {
          backend: first.backend,
          provider: first.provider,
          ok: h.ok,
          ...(h.reason ? { reason: h.reason } : {}),
          ...(h.detail ? { detail: h.detail } : {}),
          ...(h.resetsAt ? { resetsAt: h.resetsAt.toISOString() } : {}),
          checkedAt: new Date().toISOString(),
        });
        for (const s of specs) for (const r of this.router.setHealth(s, h)) this.notice(r.text);
      }),
    );
    this.retryFailed();
  }

  // ---- bus events and notices -------------------------------------------------------------------------------------

  private onBus(e: BusEvent) {
    if (!this.loaded) return;
    this.relay?.handleEvent(e);
    switch (e.type) {
      case "wake":
        this.runners.get(e.agent)?.kick();
        break;
      case "state":
        // A failed worker that runs again works on its queue item again.
        if (e.state === "working" && this.tasks.has(e.agent)) this.queue.taskResumed(e.agent);
        this.emitAgent(e.agent, { type: "state", state: e.state, ...(e.detail ? { detail: e.detail } : {}) });
        this.pushAgents();
        break;
      case "ask":
        if (e.message.kind !== "question") {
          const r = this.runners.get(e.message.from);
          if (r) this.coveredEscalation(r);
        }
        break;
      case "report":
        // A done report ends the agent's task for content refusals: its next prompt starts on the chain's first model.
        if (e.message.kind === "done") {
          this.router.taskDone(e.message.from);
          this.save();
        }
        this.host.onReport(e.message);
        break;
      case "ask_user":
        this.pushQuestions();
        break;
    }
  }

  /** One line for the user: to every view and into the log. */
  notice(text: string) {
    const at = new Date().toISOString();
    for (const c of this.views()) c.send({ type: "notice", text, at });
  }

  private logSwitch(r: SwitchRecord) {
    if (r.kind === "model_switch" && r.to) this.relay?.modelSwitch(r.agent, r.from, r.to);
    this.bus?.log.append({ at: r.ts, kind: "event", from: "kmalu", to: r.agent, text: r.text, meta: { kind: r.kind, from: r.from, to: r.to, reason: r.reason } });
  }

  // ---- state ------------------------------------------------------------------------------------------------------

  private get statePath() {
    return join(this.dir, "daemon-state.json");
  }

  private loadState(): SavedState {
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8")) as SavedState;
      return { v: 1, agents: raw.agents ?? [], queues: raw.queues ?? {}, approvedPrs: raw.approvedPrs ?? [], reviews: raw.reviews ?? [], ...(raw.planning ? { planning: raw.planning } : {}) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read ${this.statePath}: ${(e as Error).message}`);
      return { v: 1, agents: [], queues: {}, approvedPrs: [] };
    }
  }

  /** Written after every change (small file, temp + rename). */
  save() {
    if (!this.loaded || !this.bus) return;
    const state: SavedState = {
      v: 1,
      agents: [...this.runners.values()].map((r) => ({
        id: r.id,
        role: r.role,
        cwd: r.cwd,
        assignment: r.assignment,
        ...(this.tasks.get(r.id) ? { task: this.tasks.get(r.id) } : {}),
        ...(r.session ? { session: r.session } : {}),
        ...(r.escalated ? { escalated: true } : {}),
        ...(this.router.refusals(r.id) ? { refused: this.router.refusals(r.id) } : {}),
      })),
      queues: this.bus.queues(),
      approvedPrs: [...this.approvedPrs],
      reviews: this.host.snapshot(),
      ...(this.planning ? { planning: this.planning } : {}),
    };
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.statePath);
  }

  private loadScriptTools(): ScriptToolSpec[] {
    return this.config.workspace.tools.map((t) => ({
      name: t.name,
      role: t.role,
      command: t.command,
      cwd: this.config.dir,
      schema: JSON.parse(readFileSync(expandPath(t.input, this.config.dir), "utf8")),
    }));
  }

  // ---- status -----------------------------------------------------------------------------------------------------

  status(): AgentStatus[] {
    const peers = new Map(this.bus.peers().map((p) => [p.id, p]));
    return [...this.runners.values()].map((r) => {
      const task = this.tasks.get(r.id);
      const model = r.model;
      const project = task && this.config.workspace.projects[task.project];
      const moved = task && project && task.repo !== expandPath(task.child ? join(project.folder, task.child) : project.folder, this.config.dir);
      return {
        id: r.id,
        role: r.role,
        state: this.bus.state(r.id),
        ...(peers.get(r.id)?.detail ? { detail: peers.get(r.id)!.detail } : {}),
        ...(model ? { model } : {}),
        ...(task ? { task: task.brief.split("\n")[0]!.slice(0, 120), project: task.project, branch: task.branch, worktree: task.worktree, ...(task.child ? { child: task.child } : {}) } : {}),
        ...(moved ? { projectMoved: true } : {}),
        pending: r.pending + this.bus.pendingCount(r.id),
        ...(this.lastActivity.has(r.id) ? { lastActivity: new Date(this.lastActivity.get(r.id)!).toISOString() } : {}),
      };
    });
  }

  // ---- worker history ---------------------------------------------------------------------------------------------

  /** The transcript of an agent, also one without a runner. The id comes from a record, never from a request. */
  private sessionStore(agent: string): SessionStore | undefined {
    try {
      return new SessionStore(join(this.dir, "sessions"), agent);
    } catch {
      return undefined; // Not a name kmalu gives: no such file.
    }
  }

  /** The newest transcript entries of an agent. */
  sessionTail(agent: string, want?: (e: Entry) => boolean): Entry[] {
    return this.sessionStore(agent)?.tail(want) ?? [];
  }

  private runViews(): RunView[] {
    return listRuns(this.workers.all(), this.usage.lines(), (this.opts.metricsNow ?? Date.now)());
  }

  /** What an open run does now. Nothing while its agent stops. */
  private liveRun(run: WorkerRun, agents = this.status()): Live | undefined {
    const a = agents.find((x) => x.id === run.agent);
    if (!a) return undefined;
    const tail = this.sessionTail(run.agent, isStep).filter((e) => e.ts >= run.started);
    const step = doing(tail);
    const store = this.sessionStore(run.agent);
    const tasks = store && this.taskLists.read(run, store);
    const lastActivity = a.lastActivity ?? tail.at(-1)?.ts;
    return {
      state: a.state, ...(a.detail ? { detail: a.detail } : {}),
      ...(a.model ? { model: { key: a.model.key, name: a.model.name, ...(a.model.effort ? { effort: a.model.effort } : {}) } } : {}),
      ...(lastActivity ? { lastActivity } : {}), pending: a.pending, ...(step ? { doing: step } : {}), ...(tasks ? { tasks } : {}),
    };
  }

  /** `workers`, `worker` and `worker_history`. Null: no run has this key. */
  private workerAnswer(m: Extract<ClientMessage, { type: "workers" | "worker" | "worker_history" }>): DaemonMessage | null {
    const views = this.runViews();
    if (m.type === "workers") {
      const agents = this.status();
      this.taskLists.keep(new Set(views.filter((v) => !v.run.closed).map((v) => v.run.key)));
      return { type: "workers", workers: workersReport(views, (run) => this.liveRun(run, agents)) };
    }
    const v = views.find((x) => x.run.key === m.key);
    if (!v) return null;
    const entries = runEntries(this.sessionStore(v.run.agent)?.read() ?? [], v);
    if (m.type === "worker") return { type: "worker", worker: workerDetail(v, entries, v.run.closed ? undefined : this.liveRun(v.run)) };
    return { type: "worker_history", key: v.run.key, ...historyPage(entries, m.before, m.limit), ...(m.before !== undefined ? { before: m.before } : {}) };
  }

  cooldowns(): Cooldown[] {
    return this.router
      .activeCooldowns()
      .map((c) => ({ model: c.model, provider: c.provider, until: c.until === undefined ? "" : new Date(c.until).toISOString(), reason: c.reason }));
  }

  questions(): OpenQuestion[] {
    return [
      ...this.bus.openQuestions().map((q): OpenQuestion => {
        // An outward-action ask is an approval: a phone needs its passkey to answer it.
        const ask = this.guard?.ask(q.id);
        return { id: q.id, from: q.from, at: q.at, text: q.text, options: q.options, ...(ask ? { kind: "approval", agent: ask.agent, tool: ask.tool, input: ask.input } : {}) };
      }),
      ...[...this.permissions].map(([id, p]): OpenQuestion => ({
        id, from: p.agent, at: p.at, text: p.text, options: p.options,
        ...(p.approval ? { kind: "approval", agent: p.agent, tool: p.approval.tool, input: p.approval.input } : {}),
      })),
      // A worker's grant request. A phone needs its passkey to answer it, like any approval.
      ...[...this.grants.asks.values()].map((a): OpenQuestion => ({
        id: a.id, from: a.task.id, at: a.at, text: a.text, options: ["yes", "no"],
        kind: "approval", agent: a.task.id, tool: "kmalu grant", input: a.input,
      })),
    ];
  }

  /** Planning mode as clients see it. */
  planningStatus(): PlanningStatus | undefined {
    const p = this.planning;
    return p ? { topic: p.topic, file: p.file, since: p.since } : undefined;
  }

  // ---- socket -----------------------------------------------------------------------------------------------------

  private conns = new Set<Conn>();

  private statusMessage(): DaemonMessage {
    return {
      type: "status", agents: this.status(), questions: this.questions(), backends: [...this.health.values()],
      cooldowns: this.cooldowns(), orchestratorAccess: this.config.workspace.orchestrator.access,
      ...(this.web?.url ? { web: this.web.url, webCertificate: this.web.certificate } : {}),
      intake: this.intake.state, projects: this.intake.projects, queue: this.queue.list(), metrics: this.metrics.metrics(),
      ...(this.planning ? { planning: this.planningStatus() } : {}),
    };
  }

  private views(): Conn[] {
    return [...this.conns].filter((c) => c.state.kind === "view" || c.state.kind === "cli");
  }

  private resolveAgent(name: string): string {
    return (ORCHESTRATOR_ALIASES as readonly string[]).includes(name) ? ORCH : name;
  }

  private emitAgent(agent: string, event: AgentEvent) {
    if (event.type !== "state" && event.type !== "model") this.lastActivity.set(agent, Date.now());
    for (const c of this.views()) if ((c.state.subs as Set<string> | undefined)?.has(agent)) c.send({ type: "event", agent, event });
  }

  private pushAgents() {
    if (!this.loaded) return;
    const agents = this.status();
    for (const c of this.views()) c.send({ type: "agents", agents });
  }

  /** Pushed when planning mode starts or ends. */
  private pushPlanning() {
    if (!this.loaded) return;
    const planning = this.planningStatus() ?? null;
    for (const c of this.views()) c.send({ type: "planning", planning });
  }

  /** Pushed on every change of the work queue. */
  private pushQueue(items: QueueItem[]) {
    if (!this.loaded) return;
    for (const c of this.views()) c.send({ type: "queue", items });
  }

  /** Pushed when the open questions change (from a view, the phone or the orchestrator). */
  private pushQuestions() {
    if (!this.loaded) return;
    const questions = this.questions();
    const ids = questions.map((q) => q.id).join(",");
    if (ids === this.questionIds) return;
    this.questionIds = ids;
    for (const c of this.views()) c.send({ type: "questions", questions });
    this.pipe?.openItems(questions.length);
    for (const q of questions) {
      if (this.seenQuestions.has(q.id)) continue;
      this.seenQuestions.add(q.id);
      this.metrics.count(this.agentProject(q.from), "questionsAsked");
    }
    const open = new Set(questions.map((q) => q.id));
    for (const id of this.seenQuestions) if (!open.has(id)) this.seenQuestions.delete(id);
    this.metrics.changed();
  }

  // Bind one confirmation to one validated request and socket. This guards against mistakes,
  // not a same-account client that implements the protocol itself.
  private confirmations = new Map<Conn, (id?: string) => void>();

  private requestConfirmation(c: Conn, action: string) {
    return new Promise<boolean>(resolve => {
      const id = crypto.randomUUID();
      const finish = (reply?: string) => {
        clearTimeout(timer);
        this.confirmations.delete(c);
        resolve(reply === id);
      };
      const timer = setTimeout(finish, 120_000);
      this.confirmations.set(c, finish);
      c.send({ type: "grant_prompt", id, action });
    });
  }

  private onClosed(c: Conn) {
    this.confirmations.get(c)?.();
    this.conns.delete(c);
    for (const id of (c.state.calls as Set<string> | undefined) ?? []) this.calls.get(id)?.abort();
  }

  private onClient(c: Conn, m: ClientMessage, from?: { passkey: boolean }) {
    if (this.updating) {
      c.send({ type: "error", re: m.type === "input" ? m.id ?? m.type : m.type, message: "daemon restarting, retry when reconnected" });
      return;
    }
    if (!c.state.kind) {
      if (m.type !== "hello") return this.refuse(c, "send hello first");
      if (Math.floor(m.v) !== PROTOCOL_VERSION) return this.refuse(c, `protocol version ${m.v} is not supported (daemon: ${PROTOCOL_VERSION})`);
      if (m.client !== "tools" && m.client !== "view" && m.client !== "cli") return this.refuse(c, "unknown client");
      let agent: string | undefined;
      if (m.client === "tools") {
        agent = m.token ? this.tokens.get(m.token) : undefined;
        if (!agent) return this.refuse(c, "unknown token");
        c.state.agent = agent;
        c.state.calls = new Set<string>();
      }
      if (m.group !== undefined) {
        if (m.client !== "view" || typeof m.group !== "string") return this.refuse(c, "only a view client may ask for a grouped page");
        const why = groupRefusal(this.config, m.group);
        if (why) return this.refuse(c, why);
        c.state.group = m.group;
      }
      c.state.kind = m.client;
      c.state.subs = new Set<string>();
      this.conns.add(c);
      c.send({ type: "welcome", v: PROTOCOL_VERSION, workspace: this.config.dir, profile: this.config.workspace.name, pid: process.pid, owner: this.owner, ...(agent ? { agent } : {}), group: groupDirs(this.config) });
      return;
    }
    if (c.state.kind === "tools") return this.onTools(c, m);
    const fail = (message: string) => c.send({ type: "error", message, re: m.type });
    const phone = c.state.phone as { deviceId: string } | undefined;
    const source: UserSource | undefined = phone ? { phone: phone.deviceId, passkey: !!from?.passkey } : undefined;
    // A grouped page: the serving daemon checks the types too, but this workspace does not trust it for that.
    if (c.state.group && !WEB_ALLOWED.has(m.type)) return fail("not allowed from a grouped page");
    switch (m.type) {
      case "status":
        return c.send(this.statusMessage());
      case "usage": {
        const r = usageRange(m);
        if ("error" in r) return fail(r.error);
        return c.send({ type: "usage", usage: this.usage.report(r.range) });
      }
      case "limits":
        return c.send({ type: "limits", limits: this.limits.report(this.subscriptions()) });
      case "burn":
        return c.send({ type: "burn", burn: burnReport(this.usage.lines(), this.runViews(), this.limits.report(this.subscriptions()), (this.opts.metricsNow ?? Date.now)()) });
      case "machine":
        return c.send({ type: "machine", machine: this.machine.report() });
      case "workers":
      case "worker":
      case "worker_history": {
        const bad = badFields({ ...m });
        if (bad) return fail(bad);
        const answer = this.workerAnswer(m);
        return answer ? c.send(answer) : fail("unknown worker");
      }
      case "subscribe": {
        const agent = this.resolveAgent(m.agent);
        const r = this.runners.get(agent);
        if (!r) return fail(`unknown agent ${m.agent}`);
        (c.state.subs as Set<string>).add(agent);
        c.send({ type: "history", agent, entries: r.store.read().slice(-(m.tail ?? 200)) });
        return;
      }
      case "unsubscribe":
        (c.state.subs as Set<string>).delete(this.resolveAgent(m.agent));
        return;
      case "history_before": {
        const agent = this.resolveAgent(m.agent);
        const r = this.runners.get(agent);
        if (!r) return fail(`unknown agent ${m.agent}`);
        const limit = Math.min(Math.max(Math.floor(m.limit ?? 200), 1), 500);
        const older = r.store.read().filter((e) => e.ts < m.before);
        c.send({ type: "history", agent, entries: older.slice(-limit), before: m.before });
        return;
      }
      case "input":
        try {
          if (typeof m.text !== "string") return fail("input text must be a string");
          const agent = this.resolveAgent(m.agent);
          const reply = this.userInput(agent, m.text, m.id, m.replace, source);
          // A live chat notice only to the sender, outside the transcript and model context.
          if (reply) void reply.catch(() => "Command failed. Check daemon status.").then((message) => {
            if (this.conns.has(c)) c.send({ type: "event", agent, event: { type: "warning", message } });
          });
        } catch (e) {
          if (e instanceof PhoneRefusal) return c.send({ type: "error", re: m.id ?? m.type, message: e.message });
          fail((e as Error).message);
        }
        return;
      case "interrupt": {
        const r = this.runners.get(this.resolveAgent(m.agent));
        if (!r) return fail(`unknown agent ${m.agent}`);
        void r.interrupt();
        return;
      }
      case "user_reply":
        try {
          this.userReply(m.re, m.text, source);
        } catch (e) {
          if (e instanceof PhoneRefusal) return c.send({ type: "error", re: m.re, message: e.message });
          fail((e as Error).message);
        }
        return;
      case "grant_confirm": {
        const finish = this.confirmations.get(c);
        if (!finish) return fail("no pending permission change");
        finish(m.id);
        return;
      }
      case "grant":
      case "revoke":
      case "grants":
        if (c.state.kind !== "cli") return fail("CLI required");
        void this.grants.handle(m, action => this.requestConfirmation(c, action)).then(
          text => c.send({ type: "grant_result", text }),
          e => { if (this.conns.has(c)) fail((e as Error).message); },
        );
        return;
      case "shutdown":
        c.send({ type: "ok", re: "shutdown" });
        void this.stop();
        return;
      case "restart":
        if (c.state.kind !== "cli") return fail("only `kmalu restart` may restart the daemon");
        try {
          this.restart();
        } catch (e) {
          return fail((e as Error).message);
        }
        c.send({ type: "ok", re: "restart" });
        return;
      case "intake_refresh":
        void this.intake.refresh();
        return c.send({ type: "ok", re: "intake_refresh" });
      case "queue_add":
      case "queue_move":
        try {
          if (m.type === "queue_add") this.queue.add({ project: m.project, title: m.title, source: m.source, state: m.state }, "user");
          else this.queue.move(m.id, { state: m.state, before: m.before });
        } catch (e) {
          if (e instanceof QueueError) return fail(e.message);
          throw e;
        }
        return c.send({ type: "ok", re: m.type });
      case "plan_start":
      case "plan_done":
        try {
          if (m.type === "plan_start") this.planStart(m.topic, m.file, "user");
          else this.planDone(!!m.force, "user");
        } catch (e) {
          return fail((e as Error).message);
        }
        return c.send({ type: "ok", re: m.type });
      case "web_login":
        if (c.state.kind !== "cli") return fail("CLI required");
        if (!this.web?.url) return fail("the web page is off. Set [web] listen in kmalu.toml, or see the daemon log");
        return c.send({
          type: "web_login", url: this.web.loginUrl(), certificate: this.web.certificate,
          alternatives: this.web.alternatives, wildcard: this.web.wildcard,
        });
      case "phone_pair_code": {
        if (c.state.kind !== "cli") return fail("CLI required");
        if (!this.config.workspace.phone.enabled) return fail("phone pairing is off. Set [phone] enabled = true in kmalu.toml");
        if (!this.pairing || !this.web?.url?.startsWith("https://")) return fail("phone pairing needs the web page on a LAN address. Set [web] listen and allow in kmalu.toml, or see the daemon log");
        if (m.name !== undefined && typeof m.name !== "string") return fail("name must be a string");
        try {
          const host = this.web.url.slice("https://".length);
          const { code, name, expires } = this.pairing.newCode(m.name);
          return c.send({ type: "phone_pair_code", host, code, name, expires, url: pairUrl(host, code, name) });
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      case "devices_list": {
        if (c.state.kind !== "cli") return fail("CLI required");
        const { passkeys, devices } = this.devices.list();
        return c.send({
          type: "devices",
          passkeys: passkeys.map((p) => ({ name: p.name, created: p.created, lastUsed: p.lastUsed, restart: p.restart === true })),
          devices: devices.map((d) => ({ name: d.name, created: d.created, lastUsed: d.lastUsed, expires: d.expires })),
        });
      }
      case "devices_restart": {
        if (c.state.kind !== "cli") return fail("CLI required");
        if (typeof m.name !== "string" || !NAME.test(m.name) || typeof m.allow !== "boolean") return fail("invalid name or permission");
        try {
          this.devices.setRestart(m.name, m.allow);
        } catch (e) {
          return fail((e as Error).message);
        }
        this.notice("Phone restart permissions changed");
        return c.send({ type: "devices_restart", name: m.name, allow: m.allow });
      }
      case "devices_revoke": {
        if (c.state.kind !== "cli") return fail("CLI required");
        if (typeof m.name !== "string") return fail("name must be a string");
        let r;
        try {
          r = this.devices.revoke(m.name);
        } catch (e) {
          return fail((e as Error).message);
        }
        if (!r) return fail(`no passkey or device is named '${m.name}'`);
        return c.send({ type: "devices_revoked", name: m.name, passkeys: r.passkeys.length, devices: r.devices.length });
      }
      default:
        return fail(`a ${String(c.state.kind)} client cannot send ${m.type}`);
    }
  }

  private onTools(c: Conn, m: ClientMessage) {
    const agent = c.state.agent as string;
    const tools = this.tools.get(agent);
    switch (m.type) {
      case "tools_list":
        return c.send({ type: "tools", id: m.id, tools: [...(tools?.values() ?? [])].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
      case "tool_call": {
        const done = (text: string, isError?: boolean) => {
          this.calls.delete(key);
          (c.state.calls as Set<string>).delete(key);
          c.send({ type: "tool_result", id: m.id, text, ...(isError ? { isError: true } : {}) });
        };
        const key = `${c.id}:${m.id}`;
        const tool = tools?.get(m.name);
        if (!tool) return done(`unknown tool ${m.name}`, true);
        const v = tool.validate(m.arguments ?? {});
        if (!v.ok) return done(`bad input for ${tool.name}: ${v.error}`, true);
        const ac = new AbortController();
        this.calls.set(key, ac);
        (c.state.calls as Set<string>).add(key);
        tool.run(v.value, { signal: ac.signal }).then(
          (out) => done(out.text, out.isError),
          (e) => done(`${tool.name} failed: ${(e as Error).message}`, true),
        );
        return;
      }
      case "tool_cancel":
        this.calls.get(`${c.id}:${m.id}`)?.abort();
        return;
      default:
        c.send({ type: "error", message: `a tools client cannot send ${m.type}`, re: m.type });
    }
  }

  private refuse(c: Conn, message: string) {
    c.send({ type: "error", message, re: "hello" });
    c.close();
  }
}

export function defaultBackend(spec: ModelSpec, _role?: Role, access: WorkerAccess = {}): Backend {
  switch (spec.backend) {
    case "claude":
      return new ClaudeBackend(spec, access);
    case "codex":
      // Codex's workspace-write sandbox keeps every .git folder read-only, so a worker could not commit. Workers run
      // with full access (owner's decision, 21 Dec 2026); orchestrator and reviewers stay read-only (by role).
      return new CodexBackend(spec, "danger-full-access", access);
    case "opencode":
      return new OpencodeBackend(spec, access);
  }
}

/**
 * A worker in a git worktree must write the repo's git common dir (`<repo>/.git`: objects, refs, the worktree's own
 * gitdir) to commit. It lies outside the worktree, so every backend sandbox gets it as an extra writable folder.
 */
export function workerAccess(cwd: string): WorkerAccess {
  const r = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, stdout: "pipe", stderr: "ignore" });
  const dir = r.exitCode === 0 ? r.stdout.toString().trim() : "";
  if (!dir) return {};
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const inside = real(dir).startsWith(real(cwd) + "/");
  return inside ? {} : { writable: [real(dir)] };
}

/**
 * The PRs one user message approves: "lgtm 12", "lgtm #12", "lgtm owner/repo#12", and lists after one "lgtm" such as
 * "lgtm 33 and 37", "lgtm 33, 37" or "lgtm 33 & owner/repo#4". A list ends at the first word that is not a PR.
 */
export function lgtmPrs(text: string): string[] {
  const ref = String.raw`(?:[\w.-]+\/[\w.-]+#|#)?\d+\b`;
  const out: string[] = [];
  for (const list of text.matchAll(new RegExp(String.raw`\blgtm\s+(${ref}(?:\s*(?:,|&|\band\b|\s)\s*${ref})*)`, "gi"))) {
    for (const m of list[1]!.matchAll(/(?:([\w.-]+\/[\w.-]+)#|#)?(\d+)\b/g)) out.push(m[1] ? `${m[1]}#${m[2]}` : m[2]!);
  }
  return out;
}

type PermissionAnswer = { allow: boolean; message?: string; input?: unknown };

/** The reason in a no to an approval: "no: <reason>" gives the reason; other text that is not yes or no is the reason. */
export function denyReason(text: string): string {
  const t = text.trim();
  if (/^(1|yes|y)$/i.test(t)) return "";
  const m = /^(?:2|no|n)\b\s*[:,.-]?\s*([\s\S]*)$/i.exec(t);
  return (m ? m[1]! : t).trim().slice(0, 1000);
}

/** The most characters of one option's preview that a question shows. */
const PREVIEW_MAX = 8000;

/**
 * Claude's AskUserQuestion input as kmalu questions. Each option shows as "label: description"; `pick` turns the
 * user's answer (an option as shown, its number, or free text; several, comma-separated, for multiSelect) into labels.
 * An option's `preview` (the text the option is about, such as a PR title and body) goes into the question text under
 * the option's number: kmalu has no place to show it beside a focused option.
 */
export function askUserQuestion(tool: string, input: unknown) {
  if (tool !== "AskUserQuestion") return null;
  const raw = (input as { questions?: unknown })?.questions;
  if (!Array.isArray(raw) || !raw.length) return null;
  const questions = raw.map((q: any) => {
    const question = String(q?.question ?? "");
    const labels: string[] = (Array.isArray(q?.options) ? q.options : []).map((o: any) => String(o?.label ?? o ?? ""));
    const shown = (Array.isArray(q?.options) ? q.options : []).map((o: any, i: number) =>
      o?.description ? `${labels[i]}: ${o.description}` : labels[i]!);
    const one = (t: string) => {
      const s = t.trim();
      const i = shown.indexOf(s);
      if (i >= 0) return labels[i]!;
      if (/^\d+$/.test(s) && labels[Number(s) - 1]) return labels[Number(s) - 1]!;
      return s;
    };
    const multi = !!q?.multiSelect;
    const previews = (Array.isArray(q?.options) ? q.options : []).map((o: any, i: number) => {
      const p = typeof o?.preview === "string" ? o.preview.trim() : "";
      return p ? `\n\n${i + 1}) ${labels[i]}:\n${p.length > PREVIEW_MAX ? `${p.slice(0, PREVIEW_MAX)}…` : p}` : "";
    }).join("");
    return {
      question,
      text: `${q?.header ? `${q.header}: ` : ""}${question}${multi ? "\n(Several: type them, comma-separated.)" : ""}${previews}`,
      shown,
      pick: (t: string) => (multi && !shown.includes(t.trim()) ? t.split(",").map(one).filter(Boolean).join(", ") : one(t)),
    };
  });
  return { questions };
}
