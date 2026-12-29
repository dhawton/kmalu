// The contract between kmalu's core and each model backend (Codex, Claude, opencode).
// Shared by the router, the daemon and every backend adapter. Change it in its own PR.

export type Provider = "openai" | "anthropic" | "openrouter" | "opencode-go";
export type BackendKind = "codex" | "claude" | "opencode";
export type Role = "orchestrator" | "worker" | "reviewer";

/** How a backend signs in. "login" uses the CLI's own login; "api_key" passes a key from an env var. */
export type AuthMode = { kind: "login" } | { kind: "api_key"; env: string };

/** One concrete model on one backend, as resolved from the model roster. */
export interface ModelSpec {
  /** Roster key, e.g. "sonnet", "sol", "grok-4.7". */
  key: string;
  provider: Provider;
  backend: BackendKind;
  /** The id the CLI expects, e.g. "claude-sonnet-5-5", "gpt-6.2-sol", "opencode-go/glm-5.3-flash". */
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  auth: AuthMode;
}

export interface McpServerSpec {
  name: string;
  command: string[];
  env?: Record<string, string>;
}

export interface SessionOptions {
  role: Role;
  cwd: string;
  systemPrompt: string;
  /** kmalu's own tools. For role "orchestrator" these are the ONLY tools the model may use. */
  mcpServers: McpServerSpec[];
  /** Backend session id from an earlier run, to resume. */
  resumeId?: string;
  /** Extra env for the CLI process (API keys, provider options). Never logged. */
  env?: Record<string, string>;
}

/** Why a backend failed. The router decides on fallback from this. */
export type FailReason =
  | "rate_limit"      // short-term throttle; retry after a wait
  | "quota"           // subscription or usage window used up
  | "out_of_credits"  // pay-per-token balance is empty (e.g. HTTP 402)
  | "auth"            // not logged in / bad key
  | "crash"           // process exited or protocol broke
  | "timeout"         // no output for too long
  | "refused"         // provider or account setting refused the model (e.g. region)
  | "content_refused" // the model refused this content (a safety filter); the model itself is fine
  | "other";

/**
 * The tokens of one whole turn (all its model requests), as the CLI reports them. Absent fields: the CLI did not say.
 * `inputTokens` has no cache reads and no cache writes. `outputTokens` has the reasoning tokens in it.
 */
export interface TurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Part of `outputTokens`. */
  reasoningTokens?: number;
  /** The largest prompt of one request in the turn (input + cache read + cache write), when known. */
  maxPromptTokens?: number;
  /** The CLI's own cost for this turn, in USD. */
  costUsd?: number;
}

export type BackendEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; output: string; isError?: boolean }
  | { type: "warning"; message: string }
  /**
   * The CLI asks before it runs a tool (for example an organization rule that requires approval). The turn waits
   * until `answerPermission(id, ...)`.
   */
  | { type: "permission"; id: string; tool: string; input: unknown; reason?: string; toolUseId?: string }
  | { type: "turn_end"; stopReason: "done" | "interrupted"; usage?: TurnUsage }
  | { type: "error"; reason: FailReason; message: string; retryAfterMs?: number; willRetry?: boolean };

/** The used part of one limit window of a subscription login, as the provider gave it. */
export interface LimitReading {
  /** "5h", "week", "week (opus)", or the provider's own name. */
  name: string;
  minutes?: number;
  usedPercent: number;
  /** ISO time. */
  resetsAt?: string;
}

/** The name of a window by its length: 300 is "5h", 10080 is "week". */
export function windowName(minutes: number): string {
  if (minutes === 10_080) return "week";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}min`;
}

export interface Health {
  ok: boolean;
  reason?: FailReason;
  /** When the limit resets, if the backend says. */
  resetsAt?: Date;
  detail?: string;
  /** The login's limit windows, if the check gives them (Codex). */
  limits?: LimitReading[];
}

export interface Backend {
  readonly spec: ModelSpec;
  /** Start the CLI process and a session. Returns the backend's session id (for resume). */
  start(opts: SessionOptions): Promise<{ sessionId: string }>;
  /** Send one user turn. Yields events and ends after exactly one "turn_end" or a final "error". */
  send(input: string): AsyncIterable<BackendEvent>;
  /** Stop the running turn. The stream from send() then ends with turn_end { stopReason: "interrupted" }. */
  interrupt(): Promise<void>;
  /** Close the session and the process. */
  stop(): Promise<void>;
  /** Answer a "permission" event. Only backends that emit that event have it. */
  answerPermission?(id: string, allow: boolean, message?: string, input?: unknown): void;
  health(): Promise<Health>;
  /** The limit windows that the CLI sent during the last turn. Only backends whose CLI sends them have it. */
  limits?(): LimitReading[];
}
