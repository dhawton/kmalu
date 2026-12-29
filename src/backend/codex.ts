import { realpathSync } from "node:fs";
import { childEnv, CliBackend, crash, output, RpcError, servers, Wire, type Failure, type WorkerAccess } from "./process";
import { windowName, type Health, type LimitReading, type ModelSpec, type SessionOptions, type TurnUsage } from "./types";

/**
 * OpenAI's safety filter refused the content, not the model or the account: the codexErrorInfo codes for that
 * (`codex app-server generate-ts`), and the words when the code is missing ("This content was flagged for possible
 * cybersecurity risk").
 */
const CONTENT_CODES = new Set(["cyberPolicy", "bioPolicy"]);
const CONTENT_FLAGGED = /flagged for possible [\w -]*risk|\bcyber_policy\b|content (?:was |has been )?flagged/i;

export function failure(error: any): Failure {
  const info = error?.codexErrorInfo ?? error?.data?.codexErrorInfo;
  const code = typeof info === "string" ? info : Object.keys(info ?? {})[0] ?? "";
  const message = typeof error?.message === "string" ? error.message : "";
  const reason = CONTENT_CODES.has(code) || CONTENT_FLAGGED.test(message) ? "content_refused"
    : code === "rateLimitExceeded" ? "rate_limit"
    : /usageLimitExceeded|spendLimit/i.test(code) ? "quota"
    : /overloaded/i.test(code) ? "rate_limit"
    : /connection|disconnected|internalServerError/i.test(code) ? "crash"
    : code === "unauthorized" ? "auth" : "other";
  return { type: "error", reason, message: error?.message ?? "Codex turn failed" };
}

/** A path and its real path (macOS /var is /private/var). */
const real = (p: string): string[] => {
  try {
    return [p, realpathSync(p)];
  } catch {
    return [p];
  }
};

export class CodexBackend extends CliBackend {
  private turnId?: string;
  private cancelling = false;
  private denied = new Set<string>();
  /** The thread's running token total, as last reported in this process. */
  private total?: Breakdown;
  /** The running total when the turn started, and the per-request numbers of this turn. */
  private turnStart?: Breakdown;
  private requests: Breakdown[] = [];
  private error?: Failure;
  /** The limit windows of this turn's last `account/rateLimits/updated`. */
  private windows: LimitReading[] = [];
  private plans = 0;

  constructor(
    spec: ModelSpec,
    private workerSandbox: "workspace-write" | "danger-full-access" = "workspace-write",
    private access: WorkerAccess = {},
  ) {
    super(spec);
  }

  /** The orchestrator with full access keeps Codex's shell and patch tools and runs unsandboxed. */
  private full(opts?: SessionOptions) {
    return opts?.role === "orchestrator" && !!this.access.fullAccess;
  }

  /** A full-access orchestrator with connectors on keeps the owner's MCP servers and apps (connectors). */
  private connectors(opts?: SessionOptions) {
    return this.full(opts) && !!this.access.connectors;
  }

  private launch(opts?: SessionOptions) {
    return new Wire([
      "codex", "app-server", "--stdio",
      ...(this.connectors(opts) ? [] : ["-c", "mcp_servers={}", "--disable", "apps"]),
      "--disable", "multi_agent",
      // Reviewers keep the shell too: it is their only way to read files and run git, and the read-only sandbox holds.
      ...(opts?.role === "worker" || opts?.role === "reviewer" || this.full(opts) ? [] : ["--disable", "shell_tool", "--disable", "unified_exec"]),
      ...(this.spec.auth.kind === "api_key" ? [
        "-c", 'model_provider="kmalu"',
        "-c", 'model_providers.kmalu={name="OpenAI",base_url="https://api.openai.com/v1",env_key="OPENAI_API_KEY",wire_api="responses"}',
      ] : []),
    ], opts?.cwd ?? process.cwd(), childEnv(this.spec, opts?.env));
  }

  private async initialize(wire: Wire) {
    await wire.call("initialize", { clientInfo: { name: "kmalu", version: "1" } });
    wire.write({ method: "initialized" });
  }

  protected async open(opts: SessionOptions) {
    const wire = this.wire = this.launch(opts);
    this.total = undefined;
    wire.onFrame = frame => this.handle(frame);
    await this.initialize(wire);
    const worker = opts.role === "worker";
    // A read-only task gets the read-only sandbox in place of the worker's usual one.
    const full = this.full(opts);
    const sandbox = full ? "danger-full-access" : worker && !this.access.readOnly ? this.workerSandbox : "read-only";
    const writable = worker && !this.access.readOnly ? this.access.writable ?? [] : [];
    const ours = Object.entries(servers(opts)).map(([name, server]) =>
      [name, { ...server, required: true, default_tools_approval_mode: "approve" }] as const);
    // A whole `mcp_servers` table replaces the owner's servers; dotted keys add kmalu's next to them.
    const mcp = this.connectors(opts)
      ? Object.fromEntries(ours.map(([name, server]) => [`mcp_servers.${name}`, server]))
      : { mcp_servers: Object.fromEntries(ours) };
    const result = await wire.call(opts.resumeId ? "thread/resume" : "thread/start", {
      threadId: opts.resumeId, cwd: opts.cwd, model: this.spec.model, sandbox,
      // Nobody answers approval prompts for a reviewer: what the read-only sandbox refuses just fails.
      approvalPolicy: worker || full || opts.role === "reviewer" ? "never" : "on-request",
      developerInstructions: opts.systemPrompt,
      config: {
        ...mcp, web_search: "disabled", model_reasoning_effort: this.spec.effort,
        ...(sandbox === "workspace-write" ? { sandbox_workspace_write: { writable_roots: writable, network_access: true } } : {}),
      },
    });
    const expected = { "workspace-write": "workspaceWrite", "read-only": "readOnly", "danger-full-access": "dangerFullAccess" };
    if (result.model !== this.spec.model || result.sandbox?.type !== expected[sandbox])
      throw Error("Unexpected Codex model or sandbox");
    if (sandbox === "workspace-write") {
      const roots = new Set((result.sandbox.writableRoots ?? []).flatMap(real));
      if (result.sandbox.networkAccess !== true || writable.some((w) => !real(w).some((p) => roots.has(p))))
        throw Error("Codex sandbox lacks the worker's writable folders or network");
    }
    return result.thread.id;
  }

  protected async prompt(text: string) {
    this.turnId = undefined;
    this.error = undefined;
    this.turnStart = this.total;
    this.requests = [];
    this.windows = [];
    this.cancelling = false;
    this.denied.clear();
    try {
      const result = await this.wire.call("turn/start", {
        threadId: this.sessionId, input: [{ type: "text", text }],
      });
      if (this.active && !this.turnId) this.setTurn(result.turn.id);
    } catch (e) {
      this.emit(e instanceof RpcError ? failure(e.frame) : crash());
    }
  }

  private setTurn(id: string) {
    this.turnId = id;
    if (this.cancelling) void this.interrupt();
  }

  async interrupt() {
    if (!this.active) return;
    this.cancelling = true;
    if (this.turnId) {
      await this.wire.call("turn/interrupt", { threadId: this.sessionId, turnId: this.turnId })
        .catch(() => this.emit(crash()));
    }
  }

  private handle({ method, params: p, id }: any) {
    if (method && id != null) {
      if (method === "item/fileChange/requestApproval" || method === "item/commandExecution/requestApproval") {
        this.wire.write({ id, result: { decision: "decline" } });
        if (!this.denied.has(p.itemId)) {
          this.denied.add(p.itemId);
          this.emit({ type: "tool_result", id: p.itemId, output: "Approval declined", isError: true });
        }
      } else {
        this.wire.write({ id, error: { code: -32601, message: "Unsupported request" } });
      }
      return;
    }
    if (!this.active || (p?.threadId && p.threadId !== this.sessionId)) return;
    if (method === "turn/started" && !this.turnId) this.setTurn(p.turn.id);
    if (method === "item/agentMessage/delta") this.emit({ type: "text", text: p.delta });
    if (method === "account/rateLimits/updated") {
      const windows = codexLimits(p.rateLimits);
      if (windows.length) this.windows = windows;
    }
    if (method === "turn/plan/updated") {
      // The plan tool is not an item. In the transcript it is a call like any other.
      const id = `plan-${p.turnId}-${++this.plans}`;
      this.emit({ type: "tool_call", id, name: "update_plan", input: { ...(p.explanation ? { explanation: p.explanation } : {}), plan: p.plan } });
      this.emit({ type: "tool_result", id, output: "Plan updated" });
    }
    if (method === "thread/tokenUsage/updated") {
      if (p.tokenUsage?.last) this.requests.push(p.tokenUsage.last);
      if (p.tokenUsage?.total) this.total = p.tokenUsage.total;
    }
    if (method === "item/started" || method === "item/completed") {
      const item = p.item;
      if (!["mcpToolCall", "fileChange", "commandExecution"].includes(item.type)) return;
      if (method === "item/started") {
        this.emit({ type: "tool_call", id: item.id, name: item.tool ?? item.type,
          input: item.arguments ?? item.command ?? item.changes });
      } else if (!this.denied.has(item.id)) {
        this.emit({ type: "tool_result", id: item.id, isError: item.status !== "completed" || !!item.result?.isError,
          output: output(item.error ?? item.result ?? item.aggregatedOutput ?? item.status) });
      }
    }
    if (method === "error") {
      if (p.willRetry) this.emit({ ...failure(p.error), willRetry: true });
      else this.error = failure(p.error);
    }
    if (method === "turn/completed") {
      const usage = codexTurnUsage(this.turnStart, this.total, this.requests);
      if (p.turn.status === "interrupted") this.emit({ type: "turn_end", stopReason: "interrupted", usage });
      else if (this.error || p.turn.error || p.turn.status === "failed") this.emit(this.error ?? failure(p.turn.error));
      else this.emit({ type: "turn_end", stopReason: "done", usage });
    }
  }

  limits() {
    return this.windows;
  }

  async health(): Promise<Health> {
    let wire: Wire | undefined;
    let timer: Timer | undefined;
    try {
      wire = this.launch(this.opts);
      timer = setTimeout(() => void wire?.stop(), 10000);
      await this.initialize(wire);
      if (this.spec.auth.kind === "api_key") return { ok: true, detail: "Key configured, quota unknown" };
      const { account } = await wire.call("account/read", {});
      if (!account) return { ok: false, reason: "auth" };
      const { rateLimits } = await wire.call("account/rateLimits/read", {}).catch(() => ({}));
      const limits = codexLimits(rateLimits);
      const blocked = [rateLimits?.primary, rateLimits?.secondary].filter(w => w?.usedPercent >= 100);
      if (blocked.length) {
        const reset = Math.max(...blocked.map(w => w.resetsAt ?? 0));
        return { ok: false, reason: "quota", resetsAt: reset ? new Date(reset * 1000) : undefined, ...(limits.length ? { limits } : {}) };
      }
      return { ok: true, detail: rateLimits ? undefined : "Quota unknown", ...(limits.length ? { limits } : {}) };
    } catch {
      return { ok: false, reason: this.spec.auth.kind === "api_key" ? "auth" : "crash" };
    } finally {
      clearTimeout(timer);
      await wire?.stop();
    }
  }
}

/**
 * The windows of a Codex rate limit snapshot. Only the plan's own limit ("codex"; older versions give no id): models
 * with a limit of their own have another id. A window without a length has no name, so it is left out.
 */
export function codexLimits(snapshot: any): LimitReading[] {
  if ((snapshot?.limitId ?? "codex") !== "codex") return [];
  return [snapshot?.primary, snapshot?.secondary].flatMap((w) => {
    const minutes = num(w?.windowDurationMins);
    if (minutes <= 0 || typeof w.usedPercent !== "number") return [];
    return [{ name: windowName(minutes), minutes, usedPercent: w.usedPercent, ...(w.resetsAt ? { resetsAt: new Date(w.resetsAt * 1000).toISOString() } : {}) }];
  });
}

/** Codex's TokenUsageBreakdown. `inputTokens` has the cached input in it; `totalTokens` = input + output. */
export interface Breakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
const KEYS = ["totalTokens", "inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens"] as const;

/**
 * The tokens of one turn from `thread/tokenUsage/updated`. `last` is one request and `total` the whole thread, so
 * the turn is the total at its end minus the total at its start. Without a start total (the first turn of a resumed
 * thread), or when the total went down, it is the sum of the turn's requests.
 */
export function codexTurnUsage(start: Breakdown | undefined, end: Breakdown | undefined, requests: Breakdown[]): TurnUsage | undefined {
  if (!requests.length && !end) return undefined;
  const sum = (list: Breakdown[]) => Object.fromEntries(KEYS.map((k) => [k, list.reduce((a, b) => a + num(b[k]), 0)])) as Record<(typeof KEYS)[number], number>;
  let d = sum(requests);
  if (end && start) {
    const diff = Object.fromEntries(KEYS.map((k) => [k, num(end[k]) - num(start[k])])) as typeof d;
    if (KEYS.every((k) => diff[k] >= 0)) d = diff;
  } else if (end && !start && !requests.length) return undefined;
  return {
    inputTokens: Math.max(0, d.inputTokens - d.cachedInputTokens - d.cacheWriteInputTokens),
    outputTokens: d.outputTokens,
    cacheReadTokens: d.cachedInputTokens,
    cacheWriteTokens: d.cacheWriteInputTokens,
    reasoningTokens: d.reasoningOutputTokens,
    maxPromptTokens: requests.length ? Math.max(...requests.map((r) => num(r.inputTokens))) : undefined,
  };
}
