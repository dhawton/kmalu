import { realpathSync } from "node:fs";
import { childEnv, CliBackend, output, servers, Wire, WORKER_HOSTS, type Failure, type WorkerAccess } from "./process";
import { windowName, type Health, type LimitReading, type ModelSpec, type SessionOptions, type TurnUsage } from "./types";

/** The tools that edit files. A read-only worker does not get them. */
const READ_ONLY_DENIED = ["Edit", "Write", "NotebookEdit"];

// Claude matches each Bash segment separately. The space before * keeps the subcommand boundary.
const GO_COMMANDS = ["go build", "go test", "go vet", "go list", "go fmt", "gofmt"].map(cmd => `Bash(${cmd} *)`);

/** The temp folder Claude sets as TMPDIR for sandboxed commands (/tmp/claude-<uid>), with its real path. */
const claudeTemp = (): string[] => {
  const dir = `/tmp/claude-${process.getuid?.() ?? 0}`;
  return [dir, `/private${dir}`];
};

/** A path and its real path (macOS /tmp is /private/tmp). */
const real = (p: string): string[] => {
  try {
    const r = realpathSync(p);
    return r === p ? [p] : [p, r];
  } catch {
    return [p];
  }
};

export class ClaudeBackend extends CliBackend {
  constructor(spec: ModelSpec, private access: WorkerAccess = {}) {
    super(spec);
  }

  private error?: Failure;
  private cancelId?: string;
  private cancelled = false;
  private reset?: Date;
  /** The limit windows of this turn's last `rate_limit_event`. */
  private windows: LimitReading[] = [];
  private streamed = false;
  /** Open permission prompts: request id -> the tool input to allow unchanged. */
  private asks = new Map<string, unknown>();

  protected async open(opts: SessionOptions) {
    const sessionId = opts.resumeId ?? crypto.randomUUID();
    const worker = opts.role === "worker";
    // The orchestrator with full access runs like an ordinary CLI session: every native tool, nothing restricted.
    const full = opts.role === "orchestrator" && !!this.access.fullAccess;
    const reviewer = opts.role === "reviewer";
    // Reviewers read files and run git and grep through Bash, inside a sandbox with no writes and no network.
    const tools = reviewer ? ["Read", "Glob", "Grep", "Bash"] : [];
    const mcp = opts.mcpServers.map(s => "mcp__" + s.name);
    const allowed = [...tools, ...mcp];
    // Fenced Bash gets the worktree, the writable paths below and the listed hosts. acceptEdits lets the edit
    // tools work in the worktree (in `-p` nobody can answer a prompt). "off" uses bypassPermissions.
    // A read-only task is always fenced, even with `[workers] sandbox = "off"`: no edit tools, and the sandbox grants no
    // folder (the working folder is denied, which beats the default write access to it).
    const readOnly = !!this.access.readOnly;
    const fenced = readOnly || this.access.sandbox !== "off";
    const env = childEnv(this.spec, opts.env);
    const writable = [...(this.access.writable ?? [])];
    let temp = claudeTemp();
    const go = worker && fenced && !readOnly && this.workerGo(env, this.access.goCache);
    if (go) {
      // Sandboxed Bash resets TMPDIR to <CLAUDE_CODE_TMPDIR>/claude-<uid>.
      env.CLAUDE_CODE_TMPDIR = go.temp;
      temp = real(go.temp);
      writable.push(go.cache, ...temp);
    }
    const settings = {
      ...(go ? { permissions: { allow: GO_COMMANDS } } : {}),
      sandbox: {
        enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
        // macOS: lets Go tools such as gh check TLS certificates through the system trust service. Without it they
        // fail with "x509: OSStatus -26276". The host list still limits where they connect.
        enableWeakerNetworkIsolation: true,
        filesystem: readOnly ? { allowWrite: [], denyWrite: real(opts.cwd) } : { allowWrite: writable },
        network: {
          allowedDomains: [...WORKER_HOSTS, ...(this.access.hosts ?? [])], allowLocalBinding: true,
          allowUnixSockets: [...real(opts.cwd), ...temp, ...(this.access.sockets ?? [])],
        },
      },
    };
    const reviewerSettings = { sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
      filesystem: { allowWrite: [], denyWrite: real(opts.cwd) },
      network: { allowedDomains: [], allowUnixSockets: claudeTemp() },
    } };
    const workerFlags = fenced
      ? ["--settings", JSON.stringify(settings), "--permission-mode", "acceptEdits",
        ...(readOnly ? ["--disallowedTools", READ_ONLY_DENIED.join(",")] : [])]
      : ["--permission-mode", "bypassPermissions"];
    this.wire = new Wire([
      "claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json",
      "--verbose", "--include-partial-messages", "--model", this.spec.model,
      // --strict-mcp-config drops the owner's MCP servers and claude.ai connectors; only a full-access orchestrator
      // with connectors on keeps them. claude.ai connectors connect a few seconds after start, so the first turn may
      // not see them yet.
      ...(full && this.access.connectors ? [] : ["--strict-mcp-config"]), "--mcp-config", JSON.stringify({ mcpServers: servers(opts) }),
      opts.resumeId ? "--resume" : "--session-id", sessionId,
      ...(opts.systemPrompt ? ["--append-system-prompt", opts.systemPrompt] : []),
      ...(this.spec.effort ? ["--effort", this.spec.effort] : []),
      // The orchestrator's permission prompts (an organization rule that requires approval, which even
      // bypassPermissions does not skip) come to kmalu as can_use_tool requests, and the user answers them.
      ...(opts.role === "orchestrator" ? ["--permission-prompt-tool", "stdio"] : []),
      ...(worker ? workerFlags : full ? ["--permission-mode", "bypassPermissions"]
        : ["--restricted", "--tools", tools.join(","), "--permission-mode", "dontAsk",
          ...(reviewer ? ["--settings", JSON.stringify(reviewerSettings)] : [])]),
      ...(allowed.length ? ["--allowedTools", allowed.join(",")] : []),
    ], opts.cwd, env);
    this.wire.onFrame = frame => {
      // The CLI emits init only after its first user frame.
      if (frame.type === "system" && frame.subtype === "init") {
        if (frame.session_id !== sessionId || frame.model !== this.spec.model ||
          (!worker && !full && frame.tools.some((name: string) =>
            !tools.includes(name) && !mcp.some(prefix => name.startsWith(prefix + "__"))))) {
          throw Error("Unexpected Claude session or tools");
        }
      }
      if (this.active) this.handle(frame);
    };
    return sessionId;
  }

  protected async prompt(content: string) {
    this.asks.clear();
    this.windows = [];
    this.error = this.cancelId = undefined;
    this.cancelled = this.streamed = false;
    this.wire.write({ type: "user", message: { role: "user", content } });
  }

  async interrupt() {
    if (!this.active || this.cancelId) return;
    this.cancelId = crypto.randomUUID();
    this.wire.write({ type: "control_request", request_id: this.cancelId, request: { subtype: "interrupt" } });
  }

  /** `input` replaces the tool input (AskUserQuestion takes the user's answers this way). */
  answerPermission(id: string, allow: boolean, message = "The user said no.", input?: unknown) {
    if (!this.asks.has(id)) return;
    input ??= this.asks.get(id);
    this.asks.delete(id);
    const response = allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message };
    this.wire.write({ type: "control_response", response: { subtype: "success", request_id: id, response } });
  }

  private handle(frame: any) {
    switch (frame.type) {
      case "control_request": {
        const r = frame.request;
        if (r?.subtype !== "can_use_tool") break;
        this.asks.set(frame.request_id, r.input ?? {});
        const reason = [r.decision_reason, r.decision_reason_message, r.reason].find((v) => typeof v === "string" && v.trim())
          ?? (r.decision_reason_code === "org_ask_ceiling" ? "Your organization requires approval for this tool" : undefined);
        this.emit({ type: "permission", id: frame.request_id, tool: r.display_name ?? r.tool_name ?? "tool", input: r.input,
          ...(reason ? { reason } : {}), ...(r.tool_use_id ? { toolUseId: r.tool_use_id } : {}) });
        break;
      }
      case "control_response":
        if (this.cancelId && frame.response.request_id === this.cancelId)
          this.cancelled = frame.response.subtype === "success";
        break;
      case "stream_event":
        if (frame.event.delta?.type === "text_delta") {
          this.streamed = true;
          this.emit({ type: "text", text: frame.event.delta.text });
        }
        break;
      case "rate_limit_event": {
        const info = frame.rate_limit_info;
        const windows = claudeLimits(info);
        if (windows.length) this.windows = windows;
        if (info.status === "rejected") {
          this.reset = info.resetsAt ? new Date(info.resetsAt * 1000) : undefined;
          this.error = { type: "error", reason: "quota", message: "Claude usage limit reached",
            retryAfterMs: this.reset && Math.max(0, this.reset.getTime() - Date.now()) };
        } else if (info.status === "allowed_warning") {
          this.emit({ type: "warning", message: "Approaching Claude usage limit" });
        }
        break;
      }
      case "assistant":
      case "user":
        // stop_reason "refusal": the model would not answer this content (the CLI marks the assistant frame). The
        // CLI may add the category (stop_details.category, e.g. "cyber").
        if (frame.type === "assistant" && frame.message?.stop_reason === "refusal") {
          const category = frame.message.stop_details?.category;
          this.error ??= { type: "error", reason: "content_refused",
            message: typeof category === "string" && category ? `category: ${category}` : "stop reason: refusal" };
        }
        if (frame.error) {
          this.error ??= { type: "error", message: frame.error,
            reason: frame.error === "authentication_failed" ? "auth" : frame.error === "rate_limit" || frame.error === "server_error" || frame.error === "overloaded" ? "rate_limit"
              : frame.error === "billing_error" ? "out_of_credits" : "other" };
        }
        for (const block of frame.message?.content ?? []) {
          if (block.type === "text" && !this.streamed && !frame.error && frame.type === "assistant")
            this.emit({ type: "text", text: block.text });
          if (block.type === "tool_use")
            this.emit({ type: "tool_call", id: block.id, name: block.name, input: block.input });
          if (block.type === "tool_result")
            this.emit({ type: "tool_result", id: block.tool_use_id, output: output(block.content), isError: block.is_error });
        }
        this.streamed = false;
        break;
      case "result":
        if (this.cancelled && frame.is_error) this.emit({ type: "turn_end", stopReason: "interrupted", usage: claudeUsage(frame) });
        else if (this.error) this.emit(this.error);
        else if (frame.is_error) this.emit({ type: "error", reason: "other", message: output(frame.errors ?? frame.result) });
        else this.emit({ type: "turn_end", stopReason: "done", usage: claudeUsage(frame) });
    }
  }

  limits() {
    return this.windows;
  }

  /** `claude auth status` says nothing about limits: those come only with a turn. */
  async health(): Promise<Health> {
    if (this.reset && this.reset.getTime() > Date.now()) return { ok: false, reason: "quota", resetsAt: this.reset };
    try {
      const proc = Bun.spawn(["claude", "auth", "status"], {
        env: childEnv(this.spec, this.opts?.env), stdout: "ignore", stderr: "ignore", timeout: 10000,
      });
      return await proc.exited === 0 ? { ok: true } : { ok: false, reason: "auth" };
    } catch {
      return { ok: false, reason: this.spec.auth.kind === "api_key" ? "auth" : "crash" };
    }
  }
}

/** Claude's window names, with their length. */
const WINDOWS: Record<string, { name: string; minutes: number }> = {
  five_hour: { name: windowName(300), minutes: 300 },
  seven_day: { name: windowName(10_080), minutes: 10_080 },
  seven_day_opus: { name: "week (opus)", minutes: 10_080 },
  seven_day_sonnet: { name: "week (sonnet)", minutes: 10_080 },
};

/**
 * The limit windows in a `rate_limit_info`. `unifiedWindows` has, per window, `utilization` (0.01 is 1%) and `resetsAt`
 * (Unix seconds). A rejected request names its window in `rateLimitType`: that one is used up.
 */
export function claudeLimits(info: any): LimitReading[] {
  const reading = (type: string, usedPercent: number, reset: unknown): LimitReading => ({
    ...(WINDOWS[type] ?? { name: type }), usedPercent, ...(typeof reset === "number" ? { resetsAt: new Date(reset * 1000).toISOString() } : {}),
  });
  const out = new Map<string, LimitReading>();
  for (const [type, w] of Object.entries<any>(info?.unifiedWindows ?? {})) {
    const used = count(w?.utilization);
    if (used !== undefined) out.set(type, reading(type, Math.round(used * 1000) / 10, w.resetsAt));
  }
  const type = info?.rateLimitType;
  if (info?.status === "rejected" && type in WINDOWS) out.set(type, reading(type, Math.max(100, out.get(type)?.usedPercent ?? 0), info.resetsAt));
  return [...out.values()];
}

const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined);

/**
 * The turn's usage from Claude's `result` frame. `usage` covers this turn only. `total_cost_usd` adds up the whole
 * process, so the turn's cost comes from `model_usage_since_last_result` (per model, this turn only).
 */
export function claudeUsage(frame: any): TurnUsage | undefined {
  const u = frame?.usage;
  if (!u || typeof u !== "object") return undefined;
  const prompts = Array.isArray(u.iterations)
    ? u.iterations.map((i: any) => (count(i.input_tokens) ?? 0) + (count(i.cache_read_input_tokens) ?? 0) + (count(i.cache_creation_input_tokens) ?? 0))
    : [];
  const models = frame.model_usage_since_last_result;
  const costs = models && typeof models === "object" ? Object.values(models).map((m: any) => count(m?.costUSD)) : [];
  return {
    inputTokens: count(u.input_tokens), outputTokens: count(u.output_tokens),
    cacheReadTokens: count(u.cache_read_input_tokens), cacheWriteTokens: count(u.cache_creation_input_tokens),
    reasoningTokens: count(u.output_tokens_details?.thinking_tokens),
    maxPromptTokens: prompts.length ? Math.max(...prompts) : undefined,
    costUsd: costs.length && costs.every((c) => c !== undefined) ? costs.reduce((a, b) => a! + b!, 0) : undefined,
  };
}
