// One agent's loop: pick the model at each turn edge, keep one backend session, run turns with same-model retry,
// write the transcript, hand over to a new model when the router switches, and deliver bus messages at turn edges.
import type { WorkerAccess } from "../backend/process";
import type { Backend, BackendEvent, LimitReading, McpServerSpec, ModelSpec, Role, TurnUsage } from "../backend/types";
import { workerPolicy, type Grant } from "../grants/policy";
import type { Bus } from "../bus";
import { runTurn, type Assignment, type Candidate, type RetryPolicy, type Router, type SwitchRecord } from "../router";
import { buildHandover, SessionStore, TurnRecorder, type ModelSummarizer } from "../session";
import type { AgentEvent, AgentStatus } from "./protocol";

/** What a runner needs from the daemon. */
export interface RunnerHost {
  bus: Bus;
  shuttingDown(): boolean;
  router: Router;
  backend(spec: ModelSpec, role: Role, access: WorkerAccess): Backend;
  /** The MCP server spec (kmalu's tool relay) for this agent. */
  mcp(agentId: string): McpServerSpec;
  clearMcp(agentId: string): void;
  emit(agentId: string, e: AgentEvent): void;
  /** One-line notice for the user and the log. */
  notice(text: string): void;
  /** Save the daemon state (session ids changed). */
  save(): void;
  /** A worker is stuck (no model left). The daemon may move it to the covered-escalation model. */
  stuck(runner: AgentRunner): boolean;
  /** The agent has no model left and failed. */
  failed(runner: AgentRunner, why: string): void;
  toolTimeoutMs: number;
  retry?: Partial<RetryPolicy>;
  /** Ask the user to allow a tool the CLI will not run without approval. Without it, every such prompt is denied. */
  askPermission?(runner: AgentRunner, e: Extract<BackendEvent, { type: "permission" }>): Promise<{ allow: boolean; message?: string; input?: unknown }>;
  /** The turn ended: close this agent's open permission questions. */
  dropPermissions?(agentId: string): void;
  /** A turn ended (done, interrupted, or failed for good on this model): for the usage log. */
  usage?(runner: AgentRunner, turn: { spec: ModelSpec; usage?: TurnUsage; stop: "done" | "interrupted" | "error"; ms: number; limits?: LimitReading[] }): void;
  /** Writes the stored summary of old turns (checked at each turn edge, used in a hand-over). */
  summarizer?(runner: AgentRunner): ModelSummarizer | undefined;
}

export interface RunnerInit {
  id: string;
  role: Role;
  cwd: string;
  systemPrompt: string;
  assignment: Assignment;
  sessionsDir: string;
  /** Extra sandbox access for a worker (the repo's git common dir). */
  access?: WorkerAccess;
  grants?: () => Grant[];
  /** Saved backend session (daemon restart): resume it when the same model is picked. */
  session?: { id: string; target: string };
}

type Input = { text: string; source: "user" | "bus" | "kmalu"; id?: string };

/** Same model, same provider and same effort: the same backend session can go on. */
export const targetOf = (s: ModelSpec) => `${s.key}@${s.provider}${s.effort ? `:${s.effort}` : ""}`;

/** kmalu's own `ask` waits for the orchestrator on purpose: it is not a hung tool. */
const isAsk = (name: string) => /(^|__|_)ask$/.test(name) && !/ask_user$/.test(name);

const RETRY_AFTER_SWITCH = "kmalu: the last request stopped with a model error before it was done. Carry on with it from where the transcript stops.";

export class AgentRunner {
  readonly id: string;
  readonly role: Role;
  readonly cwd: string;
  readonly store: SessionStore;
  systemPrompt: string;
  assignment: Assignment;
  readonly access: WorkerAccess;
  session?: { id: string; target: string };
  /** Covered escalation was used once. */
  escalated = false;
  /** The orchestrator plans with the user (shown next to the model name). */
  mode?: "planning";
  private grants?: () => Grant[];
  // The grant service replaces this snapshot on every mutation, including renewal.
  private launchedWith?: Grant[];
  private backend?: Backend;
  private candidate?: Candidate;
  private inputs: Input[] = [];
  /** Inputs of a turn that found no model. They run first when the agent gets a model again. */
  private held: Input[] = [];
  private running = false;
  private stopped = false;
  private idle = Promise.resolve();

  constructor(init: RunnerInit, private host: RunnerHost) {
    this.id = init.id;
    this.role = init.role;
    this.cwd = init.cwd;
    this.systemPrompt = init.systemPrompt;
    this.assignment = init.assignment;
    this.access = init.access ?? {};
    this.grants = init.grants;
    this.session = init.session;
    this.store = new SessionStore(init.sessionsDir, init.id);
  }

  get busy() {
    return this.running;
  }

  /** The model in use, for status views. */
  get model(): AgentStatus["model"] | undefined {
    const c = this.candidate ?? this.host.router.current(this.id);
    return c ? { key: c.spec.key, name: c.name, ...(c.spec.effort ? { effort: c.spec.effort } : {}), ...(this.mode ? { mode: this.mode } : {}) } : undefined;
  }

  get pending() {
    return this.inputs.length + this.held.length;
  }

  // next() dequeues a message before the backend starts. Until rec.user() it exists only in this process.
  private startingTurn = false;

  get hasUnsavedInput() {
    return this.startingTurn || this.pending > 0;
  }

  /** A failed agent: try again (a model is usable again). Held inputs run first. */
  retry() {
    if (this.host.bus.state(this.id) !== "failed") return;
    this.host.bus.setState(this.id, "idle");
    this.kick();
  }

  /** Resolves when the loop is idle. */
  whenIdle(): Promise<void> {
    return this.idle;
  }

  /** Text from the user or from kmalu (a brief). Runs now if idle, else at the next turn edge. */
  input(text: string, source: Input["source"] = "user", id?: string) {
    this.inputs.push({ text, source, ...(id ? { id } : {}) });
    this.kick();
  }

  /** Change the text of a waiting input. False when it is not waiting (it ran already, or never came). */
  replace(id: string, text: string): boolean {
    const waiting = this.inputs.find((i) => i.id === id);
    if (waiting) waiting.text = text;
    return !!waiting;
  }

  /** Bus messages are waiting (a wake). */
  kick() {
    if (this.running || this.stopped) return;
    this.running = true;
    this.idle = (async () => {
      await Promise.resolve();
      try {
        await this.loop();
      } finally {
        this.running = false;
      }
    })();
  }

  async interrupt() {
    await this.backend?.interrupt().catch(() => {});
  }

  /** Stop the loop and the backend. The transcript and the session id stay (for a later resume). */
  async stop() {
    this.stopped = true;
    await this.interrupt();
    await this.idle.catch(() => {});
    await this.backend?.stop().catch(() => {});
    this.backend = undefined;
  }

  private policyChanged() {
    const current = this.grants?.();
    return (current?.length ? current : undefined) !== this.launchedWith;
  }

  private async retire() {
    await this.backend?.stop().catch(() => {});
    this.backend = undefined;
  }

  private next(edge: boolean): Input | null {
    const { bus } = this.host;
    const busPrompt = edge ? bus.turnEdge(this.id).prompt : bus.wakeTurn(this.id).prompt;
    const users = [...this.held.splice(0), ...this.inputs.splice(0)];
    const parts = [...users.map((u) => u.text), ...(busPrompt ? [busPrompt] : [])];
    if (!parts.length) return null;
    if (!busPrompt) bus.turnStart(this.id);
    const source = users.some((u) => u.source === "user") ? "user" : users.length ? users[0]!.source : "bus";
    return { text: parts.join("\n\n"), source };
  }

  private async loop() {
    let edge = false;
    for (;;) {
      if (this.stopped || this.host.shuttingDown()) return;
      // Even if inbox consumed the notice mid-turn, retire a stale backend before going idle.
      if (this.backend && this.policyChanged()) await this.retire();
      // A failed agent stays failed until new user input or `retry()`.
      if (this.host.bus.state(this.id) === "failed") {
        if (!this.inputs.length) return;
        this.host.bus.setState(this.id, "idle");
      }
      if (!edge && this.held.length && this.host.bus.state(this.id) === "idle") this.host.bus.turnStart(this.id);
      if (edge) await this.summarize();
      // Shutdown can start during retirement or summarization. Leave queued replies for the replacement.
      if (this.stopped || this.host.shuttingDown()) return;
      const input = this.next(edge);
      if (!input) return;
      this.startingTurn = true;
      try {
        await this.turn(input);
      } finally {
        this.startingTurn = false;
      }
      edge = true;
    }
  }

  /** Turn edge: summarize the old turns when the transcript has grown past the model's limit. Never fails the loop. */
  private async summarize() {
    const s = this.host.summarizer?.(this);
    if (!s) return;
    try {
      await s.ensure(this.store, { modelKey: this.candidate?.spec.key });
    } catch (e) {
      this.host.emit(this.id, { type: "warning", message: `kmalu: ${this.id} summary failed: ${(e as Error).message}` });
    }
  }

  /** One request, on as many models as it takes (each switch hands over to the next model). */
  private async turn(input: Input) {
    const { router } = this.host;
    // A new prompt (not the retry after a switch below) may start a new task for content refusals: for a worker or
    // reviewer, the first prompt after its done report; for the orchestrator, a message from the user.
    if (this.role === "orchestrator" ? input.source === "user" && router.newTask(this.id) : router.newPrompt(this.id)) this.host.save();
    let text = input.text;
    let record = true;
    for (let attempt = 0; attempt < 8 && !this.stopped; attempt++) {
      let plan = router.beforeTurn(this.id);
      if (!plan.ok && this.role === "worker" && this.host.stuck(this)) plan = router.beforeTurn(this.id);
      if (!plan.ok) {
        this.held.push(input);
        this.recordSwitch(plan.notice);
        this.host.failed(this, plan.why.join("; ") || plan.notice.text);
        return;
      }
      if (plan.notice) this.recordSwitch(plan.notice);
      let prefix = "";
      try {
        do {
          prefix = await this.ensureBackend(plan.candidate);
        } while (!this.stopped && this.policyChanged());
        if (this.stopped) return;
      } catch (e) {
        router.markFailed(plan.candidate.spec, { reason: "crash", message: (e as Error).message });
        this.host.emit(this.id, { type: "warning", message: `kmalu: ${this.id} ${plan.candidate.name} did not start: ${(e as Error).message}` });
        continue;
      }
      const failure = await this.run(prefix ? `${prefix}\n\n${text}` : text, text, input.source, record);
      if (!failure) return;
      // The model failed for good in this turn: the next model carries on from the transcript.
      text = RETRY_AFTER_SWITCH;
      record = true;
      input = { text, source: "kmalu" };
    }
  }

  /** Run one turn on the current backend. Returns the final error, if any. */
  private async run(send: string, shown: string, source: Input["source"], record: boolean) {
    const { router, bus } = this.host;
    const backend = this.backend!;
    const c = this.candidate!;
    const rec = new TurnRecorder(this.store, c.spec.key);
    if (record) rec.user(shown);
    this.startingTurn = false;
    if (bus.state(this.id) !== "working" && bus.state(this.id) !== "waiting_ask") bus.turnStart(this.id);
    this.host.emit(this.id, { type: "turn_start", source, input: shown });
    router.recordRequest(this.id);
    const started = Date.now();

    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    let failure: Extract<BackendEvent, { type: "error" }> | undefined;
    const restart = async () => {
      await backend.stop().catch(() => {});
      // Do not relaunch a crashed backend with a policy withdrawn during this turn.
      if (this.stopped || this.policyChanged()) throw Error("worker policy changed during retry");
      const r = await this.startBackend(backend, this.session?.target === targetOf(c.spec) ? this.session.id : undefined);
      this.session = { id: r.sessionId, target: targetOf(c.spec) };
      this.host.save();
    };
    try {
      for await (const e of runTurn(backend, send, { label: `${this.id} ${c.name}`, restart, policy: this.host.retry })) {
        if (e.type === "permission") {
          // Waiting for the user is not a hung tool: stop that tool's timer.
          if (e.toolUseId) {
            clearTimeout(timers.get(e.toolUseId));
            timers.delete(e.toolUseId);
          }
          const ask = this.host.askPermission;
          if (!ask) backend.answerPermission?.(e.id, false, "kmalu cannot ask the user for this tool.");
          else void ask(this, e).then((r) => backend.answerPermission?.(e.id, r.allow, r.message, r.input),
            () => backend.answerPermission?.(e.id, false));
          continue;
        }
        rec.event(e);
        if (e.type === "tool_call" && !isAsk(e.name)) {
          timers.set(e.id, setTimeout(() => {
            this.host.emit(this.id, { type: "warning", message: `kmalu: ${this.id} tool ${e.name} ran longer than ${Math.round(this.host.toolTimeoutMs / 60000)} min, stopping the turn` });
            void backend.interrupt().catch(() => {});
          }, this.host.toolTimeoutMs));
        }
        if (e.type === "tool_result") {
          clearTimeout(timers.get(e.id));
          timers.delete(e.id);
          // A failed or malformed tool call is normal (the model reads the error and tries again): it never
          // switches the model.
        }
        if (e.type === "error") {
          failure = e;
          for (const r of router.fail(this.id, e)) this.host.notice(r.text);
          // The refusal is kept for this agent's task: a restart mid-task keeps it.
          if (e.reason === "content_refused") this.host.save();
        }
        if (e.type === "turn_end" || (e.type === "error" && !e.willRetry)) {
          const turn = { spec: c.spec, stop: e.type === "error" ? "error" as const : e.stopReason, ms: Date.now() - started,
            ...(e.type === "turn_end" && e.usage ? { usage: e.usage } : {}), ...(backend.limits ? { limits: backend.limits() } : {}) };
          try {
            this.host.usage?.(this, turn);
          } catch (err) {
            this.host.emit(this.id, { type: "warning", message: `kmalu: usage log: ${(err as Error).message}` });
          }
        }
        if (e.type === "turn_end") this.host.emit(this.id, { type: "turn_end", stopReason: e.stopReason });
        else if (e.type === "error") this.host.emit(this.id, { type: "turn_end", stopReason: "error", error: `${e.reason}: ${e.message}` });
        else this.host.emit(this.id, e);
      }
    } finally {
      for (const t of timers.values()) clearTimeout(t);
      this.host.dropPermissions?.(this.id);
    }
    return failure;
  }

  private recordSwitch(n: SwitchRecord) {
    this.store.append({ type: "model_switch", from: n.from, to: n.to, reason: n.reason, text: n.text });
    this.host.notice(n.text);
    this.host.emit(this.id, { type: "model", model: n.to ? this.modelOf(n.to) : null, text: n.text });
    // A worker switch also tells the orchestrator: the new model may need a closer look.
    if (this.role !== "orchestrator" && this.host.bus.has(this.host.bus.orchestratorId)) this.host.bus.notice(this.host.bus.orchestratorId, n.text);
  }

  private modelOf(key: string): AgentStatus["model"] {
    const c = this.host.router.current(this.id);
    const mode = this.mode ? { mode: this.mode } : {};
    return c && c.spec.key === key ? { key, name: c.name, ...(c.spec.effort ? { effort: c.spec.effort } : {}), ...mode } : { key, name: key, ...mode };
  }

  private sessionOptions(resumeId?: string) {
    return {
      role: this.role, cwd: this.cwd, systemPrompt: this.systemPrompt, mcpServers: [this.host.mcp(this.id)],
      // Mark the backend itself so its shell commands inherit the interactive CLI guard.
      env: { KMALU_AGENT: this.id, KMALU_ROLE: this.role },
      ...(resumeId ? { resumeId } : {}),
    };
  }

  private async startBackend(backend: Backend, resumeId?: string) {
    try {
      return await backend.start(this.sessionOptions(resumeId));
    } catch (e) {
      await backend.stop().catch(() => {});
      this.host.clearMcp(this.id);
      throw e;
    }
  }

  /**
   * Make sure a backend runs for this candidate. Returns the hand-over text to put before the next input when a new
   * session starts on a transcript that already has turns ("" when the session goes on or is resumed).
   */
  private async ensureBackend(c: Candidate): Promise<string> {
    const target = targetOf(c.spec);
    if (this.backend && this.candidate && targetOf(this.candidate.spec) === target && !this.policyChanged()) return "";
    const changed = !this.candidate || targetOf(this.candidate.spec) !== target;
    if (this.backend) await this.retire();
    const grants = this.grants?.() ?? [];
    this.launchedWith = grants.length ? grants : undefined;
    const backend = this.host.backend(c.spec, this.role, workerPolicy(this.access, grants));
    let resumed = false;
    if (this.session?.target === target) {
      try {
        const r = await this.startBackend(backend, this.session.id);
        this.session = { id: r.sessionId, target };
        resumed = true;
      } catch {
        // The backend cannot resume: start fresh and hand over from kmalu's own transcript.
      }
    }
    if (!resumed) {
      const r = await this.startBackend(backend);
      this.session = { id: r.sessionId, target };
    }
    this.backend = backend;
    this.candidate = c;
    this.host.save();
    // The header follows the model after every switch.
    if (changed) this.host.emit(this.id, { type: "model", model: this.model ?? null });
    if (resumed) return "";
    const entries = this.store.read();
    if (!entries.some((e) => e.type === "user")) return "";
    const stored = this.store.readSummary();
    return (await buildHandover({ systemPrompt: this.systemPrompt, entries, ...(stored ? { stored } : {}) })).context;
  }
}
