import type { Backend, BackendEvent, FailReason } from "../backend/types";

// Same-model retry for one turn. Ideas from OpenBot's retry policy (see docs/retry.md); the code is our own.

export interface RetryPolicy {
  /** Same-model retries per failure reason. A reason not listed is never retried. */
  tries: Partial<Record<FailReason, number>>;
  /** First backoff wait, doubled for each retry. */
  firstWaitMs: number;
  longestWaitMs: number;
  /** Spread of the wait: 0.25 means 75% to 125%, so agents that failed together do not retry together. */
  jitter: number;
  /** If the vendor asks for a longer wait than this, do not wait: leave it to the router (switch model). */
  longestAskedWaitMs: number;
  /** No event for this long = silence. Not a limit on the whole turn. 0 turns the watch off. */
  silenceMs: number;
  /** How long to wait for a stopped stream to end before giving up on it. */
  stopGraceMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  tries: { rate_limit: 3, crash: 2, timeout: 1 },
  firstWaitMs: 500,
  longestWaitMs: 32_000,
  jitter: 0.25,
  longestAskedWaitMs: 60_000,
  silenceMs: 300_000,
  stopGraceMs: 5_000,
};

export interface TurnOptions {
  policy?: Partial<RetryPolicy>;
  /** Text for the one-line retry notice, e.g. "sr-crm-x Sonnet". Default: the model key. */
  label?: string;
  /** Start the backend again after a crash or a stuck stream. Without it those are not retried. */
  restart?: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** What the model is told when its answer broke after it had begun. */
export const CONTINUE =
  "Your last answer was cut off. Carry on from where you stopped. Do not repeat what you already did or said.";

type Failure = Extract<BackendEvent, { type: "error" }>;

/** Exponential backoff with jitter. `n` counts from 1. */
export function backoffMs(n: number, p: Pick<RetryPolicy, "firstWaitMs" | "longestWaitMs" | "jitter">, random = Math.random): number {
  const base = Math.min(p.longestWaitMs, p.firstWaitMs * 2 ** (n - 1));
  return Math.round(base * (1 - p.jitter + random() * 2 * p.jitter));
}

/** The wait before retry number `n` of this failure, or undefined if kmalu should not retry on this model. */
export function retryWait(e: Pick<Failure, "reason" | "retryAfterMs">, n: number, p: RetryPolicy, random = Math.random): number | undefined {
  if (n > (p.tries[e.reason] ?? 0)) return undefined;
  if (e.reason === "timeout") return 0;
  if (e.retryAfterMs !== undefined && e.retryAfterMs > 0) return e.retryAfterMs <= p.longestAskedWaitMs ? e.retryAfterMs : undefined;
  return backoffMs(n, p, random);
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TIMED_OUT: unique symbol = Symbol("timed out");

/**
 * Run one turn on one backend and retry on the same model when the failure passes:
 * - `rate_limit` after a wait (the vendor's `retryAfterMs` if it gave one, else backoff with jitter);
 * - `crash` after `restart`; `timeout` (silence) once, after stopping the stuck stream;
 * - an error that came after output (a mid-stream error on a 200) is retried with CONTINUE, not the first input;
 * - a backend error with `willRetry` is passed on: the backend is already retrying itself.
 * Retries show as `warning` events with a one-line notice. It ends with one `turn_end` or one final `error`;
 * the caller gives that error to `router.fail`. The router decides about other models, at the next turn edge.
 */
export async function* runTurn(backend: Backend, input: string, o: TurnOptions = {}): AsyncGenerator<BackendEvent> {
  const p: RetryPolicy = { ...DEFAULT_RETRY, ...o.policy, tries: { ...DEFAULT_RETRY.tries, ...o.policy?.tries } };
  const sleep = o.sleep ?? wait;
  const label = o.label ?? backend.spec.key;
  const used: Partial<Record<FailReason, number>> = {};
  let started = false;
  let text = input;
  let needRestart = false;

  for (;;) {
    const it = backend.send(text)[Symbol.asyncIterator]();
    const open = new Set<string>(); // tool calls with no result yet: the model is waiting, not silent
    let failure: Failure | undefined;
    let ended = false;

    while (!failure && !ended) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const next = it.next();
      const gate = p.silenceMs > 0 && open.size === 0
        ? new Promise<typeof TIMED_OUT>((r) => { timer = setTimeout(() => r(TIMED_OUT), p.silenceMs); })
        : undefined;
      const got = await (gate ? Promise.race([next, gate]) : next);
      clearTimeout(timer);

      if (got === TIMED_OUT) {
        failure = { type: "error", reason: "timeout", message: `no output for ${Math.round(p.silenceMs / 1000)} seconds` };
        needRestart = !(await stopStream(backend, it, next, p.stopGraceMs));
        break;
      }
      if (got.done) {
        failure = { type: "error", reason: "crash", message: "Backend stream ended without a result" };
        needRestart = true;
        break;
      }
      const e = got.value;
      if (e.type === "text" || e.type === "tool_call" || e.type === "tool_result") started = true;
      if (e.type === "tool_call") open.add(e.id);
      if (e.type === "tool_result") open.delete(e.id);
      if (e.type === "error" && !e.willRetry) {
        failure = e;
        needRestart = e.reason === "crash";
      } else {
        yield e;
        if (e.type === "turn_end") ended = true;
      }
    }
    if (ended || !failure) return;

    const n = (used[failure.reason] ?? 0) + 1;
    const ms = retryWait(failure, n, p, o.random);
    if (ms === undefined || (needRestart && !o.restart)) {
      yield failure;
      return;
    }
    used[failure.reason] = n;
    const secs = Math.ceil(ms / 1000);
    const why = failure.reason === "timeout" ? `silent for ${Math.round(p.silenceMs / 1000)}s` : failure.reason.replace("_", "-");
    yield { type: "warning", message: `kmalu: ${label} ${why}, ${ms ? `retrying in ${secs}s` : "carrying on"} (${n}/${p.tries[failure.reason]})` };
    if (ms) await sleep(ms);
    if (needRestart) {
      try {
        await o.restart!();
      } catch {
        yield failure;
        return;
      }
    }
    text = started ? CONTINUE : input;
  }
}

/** Interrupt a silent stream and wait a little for it to end. True if it ended cleanly (the process is usable). */
async function stopStream(backend: Backend, it: AsyncIterator<BackendEvent>, pending: Promise<IteratorResult<BackendEvent>>, graceMs: number): Promise<boolean> {
  try {
    await backend.interrupt();
    let next = pending;
    const deadline = Date.now() + graceMs;
    for (;;) {
      const left = deadline - Date.now();
      const r = await Promise.race([next, wait(Math.max(0, left)).then((): typeof TIMED_OUT => TIMED_OUT)]);
      if (r === TIMED_OUT) break;
      if (r.done || r.value.type === "turn_end" || r.value.type === "error") return !r.done && r.value.type === "turn_end";
      next = it.next();
    }
  } catch {
    // fall through: the stream is not usable
  }
  void it.return?.()?.catch(() => {});
  return false;
}
