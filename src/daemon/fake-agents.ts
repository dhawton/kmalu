// Scripted fake backends for daemon tests. A "brain" plays the model: it gets the turn input and calls kmalu tools
// through the real path (the daemon socket, with the agent's token), like a CLI's MCP client would.
import type { WorkerAccess } from "../backend/process";
import type { Backend, BackendEvent, FailReason, Health, ModelSpec, Role, SessionOptions, TurnUsage } from "../backend/types";
import { PROTOCOL_VERSION, type DaemonMessage } from "./protocol";
import { readToken, SOCKET_ENV } from "./relay";
import { connect, type Client } from "./server";

export interface Turn {
  agent: string;
  role: Role;
  spec: ModelSpec;
  input: string;
  /** Turn number of this backend session, from 1. */
  n: number;
  /** Call a kmalu tool as this agent. Emits tool_call and tool_result events. */
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  say(text: string): void;
  /** Ask permission for a native tool like a CLI would (a can_use_tool prompt). Resolves with kmalu's answer. */
  permission(tool: string, input?: unknown, reason?: string): Promise<{ allow: boolean; message?: string; input?: unknown }>;
  /** End the turn with a backend error. */
  fail(reason: FailReason, message?: string): never;
  /** Aborted when the turn is interrupted. */
  signal: AbortSignal;
  /** Set it to report token usage with the turn's end. */
  usage?: TurnUsage;
}

export type Brain = (t: Turn) => Promise<void>;

class Failed extends Error {
  constructor(readonly reason: FailReason, readonly words?: string) {
    super(reason);
  }
}

export interface FakeRecord {
  agent: string;
  spec: ModelSpec;
  access: WorkerAccess;
  starts: SessionOptions[];
  inputs: string[];
}

/** Makes ScriptBackends. `brains[agentId]` (or `brains["*worker"]` etc. by role) plays each agent. */
export class FakeAgents {
  readonly records: FakeRecord[] = [];
  /** Agent ids whose backend refuses to resume (start with resumeId throws). */
  readonly noResume = new Set<string>();

  constructor(public brains: Record<string, Brain>) {}

  factory = (spec: ModelSpec, role: Role, access: WorkerAccess = {}): Backend => new ScriptBackend(spec, role, this, access);

  brainFor(agent: string, role: Role): Brain | undefined {
    return this.brains[agent] ?? this.brains[`*${role}`] ?? (role === "reviewer" ? this.brains["*reviewer"] : undefined);
  }

  /** Every input any backend of this agent got, in order. */
  inputs(agent: string): string[] {
    return this.records.filter((r) => r.agent === agent).flatMap((r) => r.inputs);
  }

  last(agent: string): FakeRecord | undefined {
    return this.records.filter((r) => r.agent === agent).at(-1);
  }
}

export class ScriptBackend implements Backend {
  private client?: Client;
  private agent = "";
  private rec?: FakeRecord;
  private turns = 0;
  private abort?: AbortController;
  private seq = 0;
  private asks = new Map<string, (r: { allow: boolean; message?: string; input?: unknown }) => void>();

  answerPermission(id: string, allow: boolean, message?: string, input?: unknown) {
    this.asks.get(id)?.({ allow, ...(message ? { message } : {}), ...(input ? { input } : {}) });
    this.asks.delete(id);
  }

  constructor(readonly spec: ModelSpec, readonly role: Role, private fakes: FakeAgents, readonly access: WorkerAccess = {}) {}

  async start(opts: SessionOptions) {
    const env = opts.mcpServers[0]?.env ?? {};
    const client = await connect(env[SOCKET_ENV]!);
    client.send({ type: "hello", v: PROTOCOL_VERSION, client: "tools", token: readToken(env) });
    const w = await client.wait((m) => m.type === "welcome" || m.type === "error");
    if (w.type !== "welcome" || !w.agent) throw new Error("tool relay refused");
    this.agent = w.agent;
    if (opts.resumeId && this.fakes.noResume.has(this.agent)) {
      client.close();
      throw new Error("cannot resume");
    }
    this.client = client;
    this.rec = { agent: this.agent, spec: this.spec, access: this.access, starts: [opts], inputs: [] };
    this.fakes.records.push(this.rec);
    return { sessionId: opts.resumeId ?? `s-${crypto.randomUUID().slice(0, 6)}` };
  }

  async *send(input: string): AsyncIterable<BackendEvent> {
    this.rec!.inputs.push(input);
    const n = ++this.turns;
    const events: BackendEvent[] = [];
    let wake = () => {};
    let done = false;
    const push = (e: BackendEvent) => {
      events.push(e);
      wake();
    };
    const ac = (this.abort = new AbortController());
    const client = this.client!;
    const brain = this.fakes.brainFor(this.agent, this.role);
    const turn: Turn = {
      agent: this.agent,
      role: this.role,
      spec: this.spec,
      input,
      n,
      signal: ac.signal,
      say: (text) => push({ type: "text", text }),
      permission: (tool, input = {}, reason) => {
        const id = `p${++this.seq}`;
        push({ type: "tool_call", id: `u${id}`, name: tool, input });
        return new Promise((resolve) => {
          this.asks.set(id, resolve);
          push({ type: "permission", id, tool, input, toolUseId: `u${id}`, ...(reason ? { reason } : {}) });
        });
      },
      fail: (reason, message) => {
        throw new Failed(reason, message);
      },
      call: async (name, args = {}) => {
        const id = `t${++this.seq}`;
        push({ type: "tool_call", id, name, input: args });
        const onAbort = () => client.send({ type: "tool_cancel", id });
        ac.signal.addEventListener("abort", onAbort, { once: true });
        client.send({ type: "tool_call", id, name, arguments: args });
        try {
          const r = await client.wait((m): m is Extract<DaemonMessage, { type: "tool_result" }> => m.type === "tool_result" && m.id === id, 60_000);
          push({ type: "tool_result", id, output: r.text, ...(r.isError ? { isError: true } : {}) });
          return { text: r.text, isError: !!r.isError };
        } finally {
          ac.signal.removeEventListener("abort", onAbort);
        }
      },
    };
    const run = (async () => {
      try {
        if (brain) await brain(turn);
        push({ type: "turn_end", stopReason: ac.signal.aborted ? "interrupted" : "done", ...(turn.usage ? { usage: turn.usage } : {}) });
      } catch (e) {
        if (e instanceof Failed) push({ type: "error", reason: e.reason, message: e.words ?? `fake ${e.reason}` });
        else push({ type: "turn_end", stopReason: "interrupted" });
      } finally {
        done = true;
        wake();
      }
    })();
    ac.signal.addEventListener("abort", () => {
      push({ type: "turn_end", stopReason: "interrupted" });
    });
    for (;;) {
      while (events.length) {
        const e = events.shift()!;
        yield e;
        if (e.type === "turn_end" || e.type === "error") {
          void run;
          return;
        }
      }
      if (done) return;
      await new Promise<void>((r) => (wake = r));
    }
  }

  async interrupt() {
    this.abort?.abort();
  }

  async stop() {
    this.abort?.abort();
    this.client?.close();
  }

  async health(): Promise<Health> {
    return { ok: true };
  }
}

/** Wait until `cond` is true (polls). */
export async function until(cond: () => boolean, what = "condition", ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}
