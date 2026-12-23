import type { Backend, BackendEvent, Health, ModelSpec, SessionOptions } from "./types";

/** One list per send. A script without a terminal event finishes successfully. */
export class FakeBackend implements Backend {
  readonly inputs: string[] = [];
  readonly starts: SessionOptions[] = [];
  stopped = false;
  private interrupted = false;

  constructor(
    readonly spec: ModelSpec,
    readonly turns: readonly (readonly BackendEvent[])[] = [],
    public status: Health = { ok: true },
  ) {}

  async start(opts: SessionOptions) {
    this.starts.push(opts);
    this.stopped = false;
    return { sessionId: opts.resumeId ?? crypto.randomUUID() };
  }

  async *send(input: string): AsyncIterable<BackendEvent> {
    this.interrupted = false;
    const turn = this.turns[this.inputs.push(input) - 1] ?? [];
    for (const event of turn) {
      if (this.interrupted || this.stopped) break;
      yield event;
      if (event.type === "turn_end" || (event.type === "error" && !event.willRetry)) return;
    }
    yield { type: "turn_end", stopReason: this.interrupted || this.stopped ? "interrupted" : "done" };
  }

  async interrupt() { this.interrupted = true; }
  async stop() { this.stopped = true; }
  async health() { return this.status; }
}
