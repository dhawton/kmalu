import { describe, expect, test } from "bun:test";
import { FakeBackend } from "../backend/fake";
import type { Backend, BackendEvent, FailReason, ModelSpec } from "../backend/types";
import { openProfile } from "../testing/config";
import { backoffMs, CONTINUE, DEFAULT_RETRY, retryWait, Router, runTurn } from ".";

const spec: ModelSpec = { key: "sonnet", provider: "anthropic", backend: "claude", model: "m", auth: { kind: "login" } };
const err = (reason: FailReason, x: Partial<Extract<BackendEvent, { type: "error" }>> = {}): BackendEvent => ({ type: "error", reason, message: reason, ...x });
const text = (t: string): BackendEvent => ({ type: "text", text: t });
const done: BackendEvent = { type: "turn_end", stopReason: "done" };

async function run(b: Backend, o: Parameters<typeof runTurn>[2] = {}) {
  const waits: number[] = [];
  const events: BackendEvent[] = [];
  for await (const e of runTurn(b, "go", { sleep: async (ms) => void waits.push(ms), random: () => 0.5, ...o })) events.push(e);
  return { events, waits };
}

describe("retry: backoff", () => {
  test("doubles from 500 ms up to 32 s, jitter keeps it within 25%", () => {
    const p = DEFAULT_RETRY;
    expect([1, 2, 3, 7, 9].map((n) => backoffMs(n, p, () => 0.5))).toEqual([500, 1000, 2000, 32000, 32000]);
    expect(backoffMs(3, p, () => 0)).toBe(1500);
    expect(backoffMs(3, p, () => 1)).toBe(2500);
  });

  test("the vendor's wait wins; a wait that is too long means no retry", () => {
    expect(retryWait({ reason: "rate_limit", retryAfterMs: 5000 }, 1, DEFAULT_RETRY)).toBe(5000);
    expect(retryWait({ reason: "rate_limit", retryAfterMs: 61_000 }, 1, DEFAULT_RETRY)).toBeUndefined();
  });

  test("only passing reasons are retried, each up to its own number", () => {
    for (const r of ["quota", "out_of_credits", "auth", "refused", "other"] as const) expect(retryWait({ reason: r }, 1, DEFAULT_RETRY)).toBeUndefined();
    expect(retryWait({ reason: "rate_limit" }, 3, DEFAULT_RETRY)).toBeDefined();
    expect(retryWait({ reason: "rate_limit" }, 4, DEFAULT_RETRY)).toBeUndefined();
    expect(retryWait({ reason: "timeout" }, 2, DEFAULT_RETRY)).toBeUndefined();
  });
});

describe("retry: same-model retry", () => {
  test("rate limit: waits, retries on the same model, hides the failed try", async () => {
    const b = new FakeBackend(spec, [[err("rate_limit")], [err("rate_limit", { retryAfterMs: 4000 })], [text("hi")]]);
    const { events, waits } = await run(b, { label: "w1 Sonnet" });
    expect(waits).toEqual([500 * 1, 4000]);
    expect(b.inputs).toEqual(["go", "go", "go"]);
    expect(events.map((e) => e.type)).toEqual(["warning", "warning", "text", "turn_end"]);
    expect(events[0]).toMatchObject({ message: "kmalu: w1 Sonnet rate-limit, retrying in 1s (1/3)" });
  });

  test("gives up after the tries and passes the last error on", async () => {
    const b = new FakeBackend(spec, Array(5).fill([err("rate_limit")]));
    const { events } = await run(b);
    expect(b.inputs).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({ type: "error", reason: "rate_limit" });
  });

  test("a long Retry-After is not waited out: the error goes to the router at once", async () => {
    const b = new FakeBackend(spec, [[err("rate_limit", { retryAfterMs: 600_000 })]]);
    const { events, waits } = await run(b);
    expect(waits).toEqual([]);
    expect(events).toEqual([err("rate_limit", { retryAfterMs: 600_000 })]);
  });

  test("quota, auth, out_of_credits and other are never retried", async () => {
    for (const r of ["quota", "auth", "out_of_credits", "other", "refused"] as const) {
      const b = new FakeBackend(spec, [[err(r)], [text("no")]]);
      const { events } = await run(b);
      expect(b.inputs).toHaveLength(1);
      expect(events).toEqual([err(r)]);
    }
  });

  test("willRetry errors pass through: the backend retries itself", async () => {
    const b = new FakeBackend(spec, [[err("rate_limit", { willRetry: true }), text("x"), done]]);
    const { events } = await run(b);
    expect(events.map((e) => e.type)).toEqual(["error", "text", "turn_end"]);
    expect(b.inputs).toHaveLength(1);
  });

  test("a crash is retried only if the caller can restart the backend", async () => {
    const no = new FakeBackend(spec, [[err("crash")], [text("x")]]);
    expect((await run(no)).events).toEqual([err("crash")]);
    let restarts = 0;
    const yes = new FakeBackend(spec, [[err("crash")], [text("x")]]);
    const { events } = await run(yes, { restart: async () => void restarts++ });
    expect(restarts).toBe(1);
    expect(events.map((e) => e.type)).toEqual(["warning", "text", "turn_end"]);
  });

  test("a failed restart ends the turn with the crash", async () => {
    const b = new FakeBackend(spec, [[err("crash")], [text("x")]]);
    const { events } = await run(b, { restart: async () => { throw Error("no"); } });
    expect(events.at(-1)).toEqual(err("crash"));
  });
});

describe("retry: mid-stream errors (HTTP 200, then an error)", () => {
  test("after output, the retry says CONTINUE instead of repeating the task", async () => {
    const b = new FakeBackend(spec, [[text("part one"), err("rate_limit")], [text("part two")]]);
    const { events } = await run(b);
    expect(b.inputs).toEqual(["go", CONTINUE]);
    expect(events.filter((e) => e.type === "text")).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: "turn_end" });
  });

  test("with no output yet, the retry repeats the input", async () => {
    const b = new FakeBackend(spec, [[err("rate_limit")], [text("x")]]);
    await run(b);
    expect(b.inputs).toEqual(["go", "go"]);
  });
});

/** A backend whose turns hang until interrupted, as a stuck CLI does. */
class Silent implements Backend {
  readonly spec = spec;
  inputs: string[] = [];
  interrupts = 0;
  private release?: () => void;
  constructor(private readonly hangs: number, private readonly endsOnInterrupt = true) {}
  async start() { return { sessionId: "s" }; }
  async *send(input: string): AsyncIterable<BackendEvent> {
    this.inputs.push(input);
    if (this.inputs.length <= this.hangs) {
      yield text("started");
      await new Promise<void>((r) => (this.release = r));
      if (this.endsOnInterrupt) yield { type: "turn_end", stopReason: "interrupted" };
      return;
    }
    yield text("ok");
    yield done;
  }
  async interrupt() { this.interrupts++; this.release?.(); }
  async stop() {}
  async health() { return { ok: true }; }
}

describe("retry: silence watch", () => {
  test("silence (not duration) maps to timeout, then carries on once with CONTINUE", async () => {
    const b = new Silent(1);
    const { events, waits } = await run(b, { policy: { silenceMs: 30, stopGraceMs: 50 } });
    expect(b.interrupts).toBe(1);
    expect(b.inputs).toEqual(["go", CONTINUE]);
    expect(waits).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["text", "warning", "text", "turn_end"]);
    expect(events[1]).toMatchObject({ message: expect.stringContaining("silent for") });
  });

  test("a second silence ends the turn with a timeout error", async () => {
    const b = new Silent(2);
    const { events } = await run(b, { policy: { silenceMs: 30, stopGraceMs: 50 } });
    expect(events.at(-1)).toMatchObject({ type: "error", reason: "timeout", message: "no output for 0 seconds" });
  });

  test("a stream that keeps sending is never cut, however long the turn", async () => {
    const slow: Backend = {
      ...new FakeBackend(spec),
      spec,
      start: async () => ({ sessionId: "s" }),
      interrupt: async () => {},
      stop: async () => {},
      health: async () => ({ ok: true }),
      async *send() {
        for (let i = 0; i < 6; i++) { await Bun.sleep(20); yield text(String(i)); }
        yield done;
      },
    };
    const { events } = await run(slow, { policy: { silenceMs: 50 } });
    expect(events.at(-1)).toMatchObject({ type: "turn_end" });
  });

  test("a running tool call is not silence", async () => {
    const b: Backend = {
      spec, start: async () => ({ sessionId: "s" }), interrupt: async () => {}, stop: async () => {}, health: async () => ({ ok: true }),
      async *send() {
        yield { type: "tool_call", id: "1", name: "run", input: {} };
        await Bun.sleep(120);
        yield { type: "tool_result", id: "1", output: "ok" };
        yield done;
      },
    };
    const { events } = await run(b, { policy: { silenceMs: 40 } });
    expect(events.at(-1)).toMatchObject({ type: "turn_end" });
  });

  test("a stream that will not stop needs a restart; without one it ends with timeout", async () => {
    const stuck = new Silent(1, false);
    const r = await run(stuck, { policy: { silenceMs: 30, stopGraceMs: 30 } });
    expect(r.events.at(-1)).toMatchObject({ type: "error", reason: "timeout" });
    let restarts = 0;
    const again = new Silent(1, false);
    const r2 = await run(again, { policy: { silenceMs: 30, stopGraceMs: 30 }, restart: async () => void restarts++ });
    expect(restarts).toBe(1);
    expect(r2.events.at(-1)).toMatchObject({ type: "turn_end" });
  });

  test("silenceMs 0 turns the watch off", async () => {
    const b = new FakeBackend(spec, [[text("x")]]);
    expect((await run(b, { policy: { silenceMs: 0 } })).events.at(-1)).toMatchObject({ type: "turn_end" });
  });
});

describe("retry: router sees only the final error", () => {
  test("after the retries, the router marks the model and switches at the next turn", async () => {
    const router = new Router(openProfile());
    router.assign("w", { chain: "build" });
    const first = router.beforeTurn("w");
    if (!first.ok) throw Error("no model");
    const b = new FakeBackend(first.candidate.spec, Array(4).fill([err("rate_limit")]));
    for await (const e of runTurn(b, "go", { sleep: async () => {} })) if (e.type === "error") router.fail("w", e);
    const next = router.beforeTurn("w");
    expect(next.ok && next.candidate.spec.key).not.toBe(first.candidate.spec.key);
    expect(next.ok && next.notice?.text).toContain("rate-limited");
  });
});

describe("router: bad tool calls in a row", () => {
  const start = () => {
    const router = new Router(openProfile());
    router.assign("w", { chain: "build" });
    const first = router.beforeTurn("w");
    if (!first.ok) throw Error("no model");
    return { router, first: first.candidate.spec.key };
  };

  test("3 errors in a row mark the model; the agent switches at the next turn edge", () => {
    const { router, first } = start();
    expect(router.toolResult("w", true)).toBe(false);
    expect(router.toolResult("w", true)).toBe(false);
    expect(router.current("w")?.spec.key).toBe(first);
    expect(router.toolResult("w", true)).toBe(true);
    expect(router.current("w")?.spec.key).toBe(first); // never in the middle of a turn
    const next = router.beforeTurn("w");
    expect(next.ok && next.candidate.spec.key).not.toBe(first);
    expect(next.ok && next.notice?.text).toMatch(/^kmalu: w .+ kept sending bad tool calls, now /);
  });

  test("a good result resets the count", () => {
    const { router } = start();
    for (const bad of [true, true, false, true, true]) expect(router.toolResult("w", bad)).toBe(false);
  });

  test("the count starts again on the new model", () => {
    const { router } = start();
    for (let i = 0; i < 3; i++) router.toolResult("w", true);
    router.beforeTurn("w");
    expect(router.toolResult("w", true)).toBe(false);
    expect(router.toolResult("w", true)).toBe(false);
  });

  test("unknown agent or no model yet: nothing happens", () => {
    const router = new Router(openProfile());
    expect(router.toolResult("nobody", true)).toBe(false);
  });
});
