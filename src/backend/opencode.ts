import { realpathSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { childEnv, CliBackend, crash, output, RpcError, servers, Wire, type Failure, type WorkerAccess } from "./process";
import type { Health, ModelSpec, SessionOptions, TurnUsage } from "./types";

function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = resolve(path, "..");
  return join(canonical(parent), path.slice(parent.length));
}

const subpath = (path: string) => "(subpath " + JSON.stringify(canonical(resolve(path))) + ")";

/** `extra`: more folders the worker may write (the repo's git common dir). `readOnly`: neither `cwd` nor `extra`. */
export function sandboxCommand(cwd: string, temp: string, env: NodeJS.ProcessEnv, command: string[], extra: string[] = [], readOnly = false, goCache?: string) {
  if (process.platform !== "darwin") throw Error("OpenCode workers require macOS sandbox-exec");
  const home = env.HOME ?? homedir();
  // Use the canonical path checked by goBuildCache. The cache is for files only, even with open networking.
  const cache = !readOnly && goCache ? `(subpath ${JSON.stringify(goCache)})` : undefined;
  const writable = [
    ...(readOnly ? [] : [cwd, ...extra]), temp,
    join(env.XDG_DATA_HOME || join(home, ".local/share"), "opencode"),
    join(env.XDG_STATE_HOME || join(home, ".local/state"), "opencode"),
    join(env.XDG_CACHE_HOME || join(home, ".cache"), "opencode"),
  ].map(subpath);
  if (cache) writable.push(cache);
  // Seatbelt: the last matching rule wins. A read-only task's folder is denied after every allow, so a temp or XDG
  // runtime path inside it (or an ancestor of it) cannot grant a write into it.
  const protectedPaths = readOnly ? `(deny file-write* ${[cwd, ...extra].map(subpath).join(" ")})` : "";
  const profile = `(version 1)
    (allow default)
    (deny file-write*)
    (allow file-write* ${writable.join(" ")} (literal "/dev/null"))
    ${protectedPaths}
    (allow network*)
    ${cache ? `(deny network-bind (local unix-socket ${cache}))` : ""}`;
  return ["/usr/bin/sandbox-exec", "-p", profile, ...command];
}

function failure({ message, data, code }: any): Failure {
  const status = Number(data?.statusCode ?? data?.status ?? data?.httpStatus ?? data?.code ?? code);
  const detail = [message, data?.message, data?.type, data?.name, data?.code].join(" ");
  const headers = data?.headers ?? data?.responseHeaders;
  const retry = headers?.["retry-after"] ?? headers?.["Retry-After"];
  const delay = data?.retryAfterMs ?? (isNaN(Number(retry)) ? Date.parse(retry) - Date.now() : Number(retry) * 1000);
  // Words decide before the status: some vendors send a usage limit as a 5xx or a 429.
  const reason = status === 402 || /\b402\b|insufficient credits/i.test(detail) ? "out_of_credits"
    : /insufficient[_ ]quota|usage limit|spend limit|quota exceeded/i.test(detail) ? "quota"
    : status === 429 || /\b429\b|rate.limit/i.test(detail) ? "rate_limit"
    : /overloaded|high demand|at capacity/i.test(detail) || status === 529 || status === 408 || status >= 500 ? "rate_limit"
    : /china|region|hosted outside|no endpoints|EntitlementError/i.test(detail) ? "refused"
    : [401, 403].includes(status) || /unauthorized|api key/i.test(detail) ? "auth" : "other";
  return { type: "error", reason, message: message ?? "OpenCode prompt failed",
    retryAfterMs: Number.isFinite(delay) ? Math.max(0, delay) : undefined };
}

export class OpencodeBackend extends CliBackend {
  /** The session's running cost in USD (from usage_update), when known. */
  private cost?: number;
  constructor(spec: ModelSpec, private access: WorkerAccess = {}) {
    super(spec);
  }

  protected async open(opts: SessionOptions) {
    const { provider, model, effort } = this.spec;
    if (!["openrouter", "opencode-go"].includes(provider) || !model.startsWith(provider + "/"))
      throw Error("Invalid OpenCode provider/model");
    const env = childEnv(this.spec, opts.env);
    const mcpServers = Object.entries(servers(opts)).map(([name, server]) => ({
      name, ...server, env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
    }));
    // Full access: no tool allowlist (OpenCode's normal tools), no sandbox. kmalu's MCP tools stay attached.
    const full = opts.role === "orchestrator" && !!this.access.fullAccess;
    const tools: Record<string, boolean> = { "*": false };
    // Reviewers get the shell for git and grep only where the sandbox below runs (macOS): it allows no writes to
    // their folder. Elsewhere they keep the read tools.
    const reviewer = opts.role === "reviewer";
    const reviewerShell = reviewer && process.platform === "darwin";
    if (reviewer) Object.assign(tools, { read: true, glob: true, grep: true, list: true, ...(reviewerShell ? { bash: true } : {}) });
    for (const { name } of mcpServers) tools[name + "_*"] = true;
    // A read-only worker keeps its other tools (shell too, inside the sandbox below) but loses the edit tools.
    const readOnly = opts.role === "worker" && !!this.access.readOnly;
    const slug = model.slice(provider.length + 1);
    const options = {
      reasoningEffort: effort,
      provider: provider === "openrouter" ? { zdr: true, data_collection: "deny", require_parameters: true } : undefined,
    };
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      model, small_model: model, default_agent: "build",
      agent: { build: { prompt: opts.systemPrompt || undefined, tools: full ? undefined : opts.role !== "worker" ? tools : readOnly ? { edit: false, write: false, patch: false } : undefined,
        ...(readOnly ? { permission: { edit: "deny" } } : {}) } },
      provider: { [provider]: { models: { [slug]: { options } } } },
    });
    let cmd = ["opencode", "acp"];
    if (reviewerShell || (opts.role === "worker" && (readOnly || !this.access.admin))) {
      const go = reviewer || readOnly ? undefined : this.workerGo(env, this.access.goCache);
      const temp = go?.temp ?? this.privateTemp(env);
      cmd = sandboxCommand(opts.cwd, temp, env, cmd, reviewer ? [] : this.access.writable, readOnly || reviewer, go?.cache);
    }
    const wire = this.wire = new Wire(cmd, opts.cwd, env);
    wire.onFrame = frame => {
      if (frame.method && frame.id != null) {
        // Nobody can answer a prompt here. Full access allows what the CLI asks; every other role declines.
        const allow = full ? (["allow_once", "allow_always"].map(kind => frame.params?.options?.find((o: any) => o.kind === kind)).find(Boolean)) : undefined;
        const response = frame.method === "session/request_permission"
          ? { result: { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } } }
          : { error: { code: -32601, message: "Unsupported request" } };
        wire.write({ jsonrpc: "2.0", id: frame.id, ...response });
      } else if (frame.method === "session/update" && this.active && frame.params.sessionId === this.sessionId) {
        this.update(frame.params.update);
      }
    };
    await wire.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "kmalu", version: "1" } });
    const result = await wire.call(opts.resumeId ? "session/load" : "session/new", {
      sessionId: opts.resumeId, cwd: opts.cwd, mcpServers,
    });
    const sessionId = opts.resumeId ?? result.sessionId;
    // usage_update carries the session's running cost. A new session starts at 0; a loaded one is not known yet.
    this.cost = opts.resumeId ? undefined : 0;
    await wire.call("session/set_config_option", { sessionId, configId: "model", value: model });
    return sessionId;
  }

  private update(u: any) {
    if (u.sessionUpdate === "usage_update" && u.cost?.currency === "USD" && typeof u.cost.amount === "number") this.cost = u.cost.amount;
    if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text")
      this.emit({ type: "text", text: u.content.text });
    if (u.sessionUpdate === "tool_call")
      this.emit({ type: "tool_call", id: u.toolCallId, name: u.title ?? u.kind, input: u.rawInput });
    if (["tool_call", "tool_call_update"].includes(u.sessionUpdate) && ["completed", "failed"].includes(u.status))
      this.emit({ type: "tool_result", id: u.toolCallId, output: output(u.rawOutput ?? u.content), isError: u.status === "failed" });
  }

  protected async prompt(text: string) {
    const costStart = this.cost;
    try {
      const result = await this.wire.call("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] });
      // ACP "refusal": the model would not answer this prompt. That is about the content, not the model or the region.
      if (result.stopReason === "refusal") this.emit({ type: "error", reason: "content_refused", message: "Prompt refused" });
      else this.emit({ type: "turn_end", stopReason: result.stopReason === "cancelled" ? "interrupted" : "done",
        usage: opencodeUsage(result.usage, costStart, this.cost) });
    } catch (e) {
      this.emit(e instanceof RpcError ? failure(e.frame) : crash());
    }
  }

  async interrupt() {
    if (this.active) this.wire.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
  }

  async health(): Promise<Health> {
    try {
      const env = childEnv(this.spec, this.opts?.env);
      if (!Bun.which("opencode", { PATH: env.PATH })) return { ok: false, reason: "crash" };
      if (this.spec.auth.kind === "api_key") return { ok: true, detail: "Key configured, balance unknown" };
      const proc = Bun.spawn(["opencode", "auth", "list"], { env, stdout: "pipe", stderr: "ignore", timeout: 10000 });
      const list = await new Response(proc.stdout).text();
      if (await proc.exited !== 0) return { ok: false, reason: "crash" };
      const pattern = this.spec.provider === "openrouter" ? /openrouter/i : /opencode[ -]go/i;
      return pattern.test(list) ? { ok: true } : { ok: false, reason: "auth" };
    } catch {
      return { ok: false, reason: this.spec.auth.kind === "api_key" ? "auth" : "crash" };
    }
  }
}

const tokens = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined);

/**
 * The turn's usage from the ACP prompt result. OpenCode counts input without cache, and output without reasoning
 * (`totalTokens` = input + output + thought + cache read + cache write). The cost is the change of the session's running
 * cost (usage_update) over the turn; no change (OpenCode Go reports 0) means the cost is not known.
 */
export function opencodeUsage(u: any, costStart: number | undefined, costEnd: number | undefined): TurnUsage | undefined {
  if (!u || typeof u !== "object") return undefined;
  const thought = tokens(u.thoughtTokens) ?? 0;
  const output = tokens(u.outputTokens);
  return {
    inputTokens: tokens(u.inputTokens), outputTokens: output === undefined ? undefined : output + thought,
    cacheReadTokens: tokens(u.cachedReadTokens) ?? 0, cacheWriteTokens: tokens(u.cachedWriteTokens) ?? 0, reasoningTokens: thought,
    costUsd: costStart !== undefined && costEnd !== undefined && costEnd > costStart ? costEnd - costStart : undefined,
  };
}
