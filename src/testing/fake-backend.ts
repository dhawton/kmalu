// Test stub with the same shape as src/backend/fake.ts (owned by the backends work).
// Swap imports to "../backend/fake" once that file is on main, then delete this one.
import type { Backend, BackendEvent, Health, ModelSpec, SessionOptions } from "../backend/types";

export class FakeBackend implements Backend {
  readonly inputs: string[] = [];
  readonly starts: SessionOptions[] = [];
  stopped = false;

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
    const turn = this.turns[this.inputs.push(input) - 1] ?? [];
    for (const event of turn) {
      yield event;
      if (event.type === "turn_end" || (event.type === "error" && !event.willRetry)) return;
    }
    yield { type: "turn_end", stopReason: "done" };
  }

  async interrupt() {}
  async stop() { this.stopped = true; }
  async health() { return this.status; }
}
