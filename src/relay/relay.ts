// The phone path: posts the bus events that need the user to the relay, and turns the user's replies into
// `user_reply` messages for the orchestrator. Entry point for the daemon: `startRelay`.
//
//   const relay = startRelay({ bus, config: workspace.relay, profile: workspace.name });
//   // in the bus's onEvent hook:  relay?.handleEvent(event);
//   // when an agent changes model: relay?.modelSwitch(agent, "sonnet", "sol");
//   // on shutdown:                await relay?.stop();
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Bus, BusEvent } from "../bus/bus";
import { USER, type Message } from "../bus/types";
import {
  HttpRelay,
  MAX_BODY,
  MAX_EVENTS_PER_POST,
  RelayError,
  tokenSource,
  type AgentStateWire,
  type EventKind,
  type Relay,
  type RelayEvent,
  type RelayReply,
  type RelayStatus,
} from "./client";
import type { RelayConfig, RemoteMode } from "./config";

/** The sender id of a reply that came from the phone. */
export const PHONE_ID = `${USER}-phone`;

export interface StartRelayOptions {
  bus: Bus;
  config: RelayConfig;
  /** Profile name for the relay (used when `config.profile` is not set). */
  profile: string;
  /** Replace the HTTP client (tests, or a later transport). */
  relay?: Relay;
  /** Where lines for the operator go. Never gets the token. Default: stderr. */
  log?: (line: string) => void;
  /** The status snapshot. Default: built from `bus.peers()`. */
  status?: () => RelayStatus;
  env?: Record<string, string | undefined>;
  /** Retry delays in ms. Default 1 s up to 60 s. */
  backoff?: { base: number; max: number };
  /** File that holds the events not yet delivered, so they survive a crash or restart. Default: memory only. */
  queueFile?: string;
}

export interface RelayHandle {
  handleEvent(e: BusEvent): void;
  /** A model switch notice (sent only when `notify_model_switch` is on). */
  modelSwitch(agent: string, from: string, to: string): void;
  /** Resolves when everything queued has been sent or dropped (for tests and shutdown). */
  flush(): Promise<void>;
  stop(): Promise<void>;
}

const WIRE_STATE: Record<string, AgentStateWire> = {
  working: "working",
  waiting_ask: "blocked",
  waiting_dialog: "blocked",
  idle: "idle",
  failed: "gone",
};

/** Starts the relay client. Returns null when `[relay]` is absent or not enabled. */
export function startRelay(opts: StartRelayOptions): RelayHandle | null {
  if (!opts.config.enabled) return null;
  const log = opts.log ?? ((l: string) => console.error(l));
  let http: HttpRelay | undefined;
  let relay = opts.relay;
  if (!relay) {
    http = new HttpRelay(opts.config.url!, tokenSource(opts.config, opts.env));
    relay = http;
  }
  return new RelayClient(opts, relay, http, log);
}

class RelayClient implements RelayHandle {
  private queue: RelayEvent[];
  private running = true;
  private abort = new AbortController();
  private wake?: () => void;
  private seen = new Set<string>();
  private profile: string;
  private remote: RemoteMode;
  private loops: Promise<void>[];
  private backoff: { base: number; max: number };

  constructor(
    private o: StartRelayOptions,
    private relay: Relay,
    private http: HttpRelay | undefined,
    private logLine: (l: string) => void,
  ) {
    this.profile = o.config.profile ?? o.profile;
    this.remote = o.config.remote;
    this.backoff = o.backoff ?? { base: 1000, max: 60_000 };
    this.queue = this.loadQueue();
    this.loops = [this.sendLoop(), this.replyLoop(), this.statusLoop()];
  }

  // ---- logging (the token never gets in) -----------------------------------------------------------------------

  private log(line: string): void {
    const clean = this.http ? this.http.scrub(line) : line;
    try {
      this.logLine(`kmalu relay: ${clean}`);
    } catch {
      // A broken logger must not stop the relay.
    }
  }

  // ---- bus events -> relay events ------------------------------------------------------------------------------

  handleEvent(e: BusEvent): void {
    switch (e.type) {
      case "ask":
        return this.push(e.message, e.message.kind, e.message.from, []);
      case "report":
        if (e.message.kind === "done") this.push(e.message, "done", e.message.from, []);
        return;
      case "ask_user":
        return this.push(e.message, "orch", "", e.message.options);
      case "stopped_without_report":
        return this.pushRaw("stopped", e.agent, `${e.agent} stopped without a report`, "", []);
      default:
        return;
    }
  }

  modelSwitch(agent: string, from: string, to: string): void {
    if (!this.o.config.notify_model_switch) return;
    this.pushRaw("progress", agent, `${agent}: model ${from} → ${to}`, "", []);
  }

  private push(m: Message, kind: EventKind, task: string, options: string[]): void {
    const seq = this.seqOf(m.id);
    if (seq === undefined) return this.log(`cannot find message ${m.id} in the log; event not sent`);
    this.enqueue({ seq, profile: this.profile, task, kind, title: titleOf(m.text), body: m.text, options, at: m.at });
  }

  /** Events that are not bus messages: they get the next log number by writing a log event. */
  private pushRaw(kind: EventKind, task: string, title: string, body: string, options: string[]): void {
    const at = new Date().toISOString();
    const entry = this.o.bus.log.append({ at, kind: "event", from: "kmalu", to: "user-phone", text: title });
    this.enqueue({ seq: entry.seq, profile: this.profile, task, kind, title, body, options, at });
  }

  private seqOf(id: string): number | undefined {
    const all = this.o.bus.log.read();
    for (let i = all.length - 1; i >= 0; i--) if (all[i]!.id === id) return all[i]!.seq;
    return undefined;
  }

  private enqueue(ev: RelayEvent): void {
    const f = filterEvent(ev, this.remote);
    if (!f) return;
    this.queue.push(f);
    this.persist(); // on disk before any delivery attempt
    this.wake?.();
  }

  // ---- durable queue -------------------------------------------------------------------------------------------

  private loadQueue(): RelayEvent[] {
    const file = this.o.queueFile;
    if (!file || !existsSync(file)) return [];
    try {
      const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!Array.isArray(raw)) throw new Error("not a list");
      const out: RelayEvent[] = [];
      for (const e of raw as RelayEvent[]) {
        if (!e || typeof e.seq !== "number" || typeof e.body !== "string") continue;
        const f = filterEvent(e, this.remote); // the privacy setting may be stricter now
        if (f) out.push(f);
      }
      if (out.length) this.logLine(`kmalu relay: recovered ${out.length} queued event(s)`);
      return out;
    } catch (err) {
      this.logLine(`kmalu relay: queue file unreadable (${describe(err)}); starting empty`);
      return [];
    }
  }

  /** Writes the whole queue to a temp file, then renames it over the old one. */
  private persist(): void {
    const file = this.o.queueFile;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.queue), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      this.log(`could not save the event queue (${describe(err)})`);
    }
  }

  // ---- send loop: batches, retry with backoff, permanent errors dropped ----------------------------------------

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      this.abort.signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
    });
  }

  private async sendLoop(): Promise<void> {
    let delay = this.backoff.base;
    while (this.running) {
      if (!this.queue.length) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
          this.abort.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        this.wake = undefined;
        continue;
      }
      const batch = this.queue.slice(0, MAX_EVENTS_PER_POST);
      try {
        await this.sendBatch(batch);
        this.queue.splice(0, batch.length);
        this.persist();
        delay = this.backoff.base;
      } catch (err) {
        if (!this.running) return;
        this.log(`sending events failed (${describe(err)}); retry in ${delay} ms`);
        await this.sleep(delay);
        delay = Math.min(delay * 2, this.backoff.max);
      }
    }
  }

  /** Sends a batch. On a permanent error, sends one by one and drops the bad ones. Throws on a retryable error. */
  private async sendBatch(batch: RelayEvent[]): Promise<void> {
    try {
      await this.relay.events(batch);
    } catch (err) {
      if (!(err instanceof RelayError && err.permanent)) throw err;
      if (batch.length === 1) {
        this.log(`relay refused event seq ${batch[0]!.seq} (${describe(err)}); dropped`);
        return;
      }
      for (let i = 0; i < batch.length; i++) {
        const ev = batch[i]!;
        try {
          await this.relay.events([ev]);
        } catch (e) {
          if (e instanceof RelayError && e.permanent) this.log(`relay refused event seq ${ev.seq} (${describe(e)}); dropped`);
          else {
            // Keep the rest of the batch for the next try: the ones before it are already sent.
            this.queue.splice(0, i);
            this.persist();
            throw e;
          }
        }
      }
    }
  }

  async flush(): Promise<void> {
    const until = Date.now() + 10_000;
    while (this.queue.length && this.running && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  }

  // ---- status ------------------------------------------------------------------------------------------------

  private snapshot(): RelayStatus {
    if (this.o.status) return this.o.status();
    const bus = this.o.bus;
    const orch = bus.has(bus.orchestratorId) ? bus.state(bus.orchestratorId) : "idle";
    return {
      profile: this.profile,
      tasks: bus.peers().map((p) => ({
        id: p.task ?? p.id,
        project: "",
        status: p.state,
        agent_state: WIRE_STATE[p.state] ?? "unknown",
        branch: p.branch ?? "",
        pr: "",
      })),
      orchestrator: { kind: "orchestrator", state: WIRE_STATE[orch] ?? "unknown" },
    };
  }

  private async statusLoop(): Promise<void> {
    const every = this.o.config.status_interval_seconds * 1000;
    while (this.running) {
      const s = filterStatus({ ...this.snapshot(), profile: this.profile }, this.remote);
      if (s) {
        try {
          await this.relay.status(s);
        } catch (err) {
          if (!this.running) return;
          this.log(`status failed (${describe(err)})`);
        }
      }
      await this.sleep(every);
    }
  }

  // ---- replies -> user_reply ---------------------------------------------------------------------------------

  private async replyLoop(): Promise<void> {
    if (this.remote === "off") return;
    let delay = this.backoff.base;
    while (this.running) {
      try {
        const replies = await this.relay.claim(this.o.config.reply_wait_seconds, this.abort.signal);
        let waitBeforeRetry = false;
        for (const r of replies) if (!(await this.deliver(r))) waitBeforeRetry = true;
        if (waitBeforeRetry) {
          await this.sleep(delay);
          delay = Math.min(delay * 2, this.backoff.max);
        } else delay = this.backoff.base;
      } catch (err) {
        if (!this.running) return;
        this.log(`reading replies failed (${describe(err)}); retry in ${delay} ms`);
        await this.sleep(delay);
        delay = Math.min(delay * 2, this.backoff.max);
      }
    }
  }

  /** Gives one reply to the orchestrator, then acks it. Returns false when it must be tried again later. */
  private async deliver(r: RelayReply): Promise<boolean> {
    const bus = this.o.bus;
    if (!this.seen.has(r.id)) {
      if (!bus.has(bus.orchestratorId)) {
        this.log(`reply ${r.id}: the orchestrator is not running yet; will retry`);
        return false;
      }
      const re = r.event_seq === null ? "" : (bus.log.read().find((e) => e.seq === r.event_seq)?.id ?? "");
      try {
        // Always to the orchestrator, never to a worker.
        bus.post({ type: "user_reply", from: PHONE_ID, to: bus.orchestratorId, text: r.text, re });
      } catch (err) {
        this.log(`reply ${r.id} could not go on the bus (${describe(err)}); will retry`);
        return false;
      }
      this.seen.add(r.id);
    }
    try {
      await this.relay.ack(r.id);
    } catch (err) {
      this.log(`ack of reply ${r.id} failed (${describe(err)}); will retry`);
      return false;
    }
    return true;
  }

  // ---- stop --------------------------------------------------------------------------------------------------

  async stop(): Promise<void> {
    this.running = false;
    this.abort.abort();
    this.wake?.();
    await Promise.allSettled(this.loops);
  }
}

// ---- helpers -------------------------------------------------------------------------------------------------------

/** First line of the text, cut to 120 characters. */
function titleOf(text: string): string {
  const line = text.split("\n", 1)[0]!.trim();
  return line.length > 120 ? `${line.slice(0, 117)}...` : line || "(no text)";
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The privacy setting. Everything that goes to the relay passes through these two. */
export function filterEvent(e: RelayEvent, remote: RemoteMode): RelayEvent | null {
  if (remote === "off") return null;
  if (remote === "names-only") return { ...e, title: `${e.task || "The orchestrator"} needs you`, body: "", options: [] };
  return { ...e, body: e.body.length > MAX_BODY ? `${e.body.slice(0, MAX_BODY - 20)}\n[cut]` : e.body };
}

export function filterStatus(s: RelayStatus, remote: RemoteMode): RelayStatus | null {
  if (remote === "off") return null;
  if (remote === "names-only") return { ...s, tasks: s.tasks.map((t) => ({ ...t, branch: "", pr: "" })) };
  return s;
}
