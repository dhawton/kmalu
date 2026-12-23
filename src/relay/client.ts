// HTTP client for the relay server (events, status, reply long-poll, ack). The token is read lazily, held in
// memory only, sent only in the Authorization header and never logged.
import type { RelayConfig } from "./config";

export const MAX_EVENTS_PER_POST = 20;
export const MAX_BODY = 60_000;

export type EventKind = "question" | "blocked" | "escalation" | "done" | "progress" | "stopped" | "gone" | "orch";
export type AgentStateWire = "idle" | "working" | "blocked" | "done" | "unknown" | "gone";

export interface RelayEvent {
  seq: number;
  profile: string;
  task: string;
  kind: EventKind;
  title: string;
  body: string;
  options: string[];
  at: string;
}
export interface RelayStatus {
  profile: string;
  tasks: { id: string; project: string; status: string; agent_state: AgentStateWire; branch: string; pr: string }[];
  orchestrator: { kind: string; state: AgentStateWire };
}
export interface RelayReply {
  id: string;
  profile: string;
  event_seq: number | null;
  task: string;
  text: string;
  at: string;
}

export class RelayError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
  /** The relay will never take this request. */
  get permanent(): boolean {
    return [400, 413, 422].includes(this.status);
  }
}

export interface Relay {
  events(events: RelayEvent[]): Promise<void>;
  status(s: RelayStatus): Promise<void>;
  claim(waitSeconds: number, signal?: AbortSignal): Promise<RelayReply[]>;
  ack(id: string): Promise<void>;
}

/** Looks the token up. Returns null when there is none. */
export type TokenSource = () => Promise<string | null>;

export class HttpRelay implements Relay {
  private token: string | null = null;
  private base: string;

  constructor(url: string, private findToken: TokenSource) {
    const u = new URL(url);
    if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname))
      throw new Error("the relay URL must use https (http only for localhost)");
    this.base = u.href.replace(/\/+$/, "");
  }

  /** Removes the token from any text before it is logged. */
  scrub(text: string): string {
    return this.token ? text.split(this.token).join("[token]") : text;
  }

  private async getToken(): Promise<string> {
    this.token ??= await this.findToken();
    if (!this.token) throw new RelayError("no relay token (check token_env or token_command)", 0);
    return this.token;
  }

  private async post(path: string, body: unknown, timeoutMs = 20_000, signal?: AbortSignal): Promise<Response> {
    const token = await this.getToken();
    const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
    const res = await fetch(this.base + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
      redirect: "error", // never carry the token to another host
    });
    if (res.status === 401) this.token = null; // it may have changed: look again next time
    if (!res.ok) throw new RelayError(`${path}: HTTP ${res.status}`, res.status);
    return res;
  }

  async events(events: RelayEvent[]): Promise<void> {
    await this.post("/bridge/events", { events });
  }
  async status(s: RelayStatus): Promise<void> {
    await this.post("/bridge/status", s);
  }
  async claim(wait: number, signal?: AbortSignal): Promise<RelayReply[]> {
    const res = await this.post("/bridge/replies/claim", { wait }, (wait + 15) * 1000, signal);
    if (res.status === 204) return [];
    const j = await res.json();
    if (!Array.isArray(j)) throw new Error("/bridge/replies/claim: not an array");
    return j as RelayReply[];
  }
  async ack(id: string): Promise<void> {
    await this.post(`/bridge/replies/${encodeURIComponent(id)}/ack`, {});
  }
}

/** Token from an env var or from a command that prints it. The value is never printed. */
export function tokenSource(cfg: Pick<RelayConfig, "token_env" | "token_command">, env: Record<string, string | undefined> = process.env): TokenSource {
  return async () => {
    if (cfg.token_env) {
      const v = env[cfg.token_env]?.trim();
      if (v) return v;
    }
    if (cfg.token_command) return await output(cfg.token_command);
    return null;
  };
}

async function output(cmd: string[]): Promise<string | null> {
  try {
    const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 });
    const out = (await new Response(p.stdout).text()).trim();
    return (await p.exited) === 0 && out ? out : null;
  } catch {
    return null;
  }
}
