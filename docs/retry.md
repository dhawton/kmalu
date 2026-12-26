# Retry and fallback

What OpenBot does when a model call fails, what kmalu does, and what we changed.
Source for OpenBot: `shared/model-retry.ts`, `shared/model-retry.json` and `docs/configuration.md` in
github.com/CopilotKit/openbot (MIT). We copied no code. We took the ideas and wrote our own in `src/router/retry.ts`.

## What OpenBot does

**Sorting an error.** Every error is one of three kinds:
- *temporary*: ask again after a wait. These are 408, 409, 429, 5xx, a dropped connection, a stalled stream and a
  proxy saying "nothing is there" (521, 522, 523, 530).
- *needs the person*: never ask again. These are out of credit or a spend cap, a daily quota, 402, a bad key
  (401, 403) and a provider that is not set up for the model.
- *other*: any other 4xx. The same request would fail again.

**Words beat status.** If the text says "usage limit", "insufficient quota" or "no credits", the error needs the
person, even when it came as a 429 or a 500. A vendor once sent a plan limit as a 500. Read by status alone, it was
retried ten times for nothing. A header `x-should-retry: false` also stops retries.

**Tries.** At most 10 retries per call. Per kind: throttled 10, server 10, dropped 10, stalled 1, unreached 2.

**Backoff.** 500 ms, doubled each try, up to 32 s. Jitter of 25% either way, so many agents do not retry together.

**Retry-After.** The vendor's wait replaces the backoff. It is read from `retry-after-ms`, `retry-after` (seconds or
a date) and from the body ("retry in 10.2s"). If the wait is longer than 60 s (300 s when nobody watches), OpenBot
does not wait. The run stops and tells the person.

**Silence watch.** `BOT_MODEL_SILENCE_SECONDS` (default 300) is how long a provider may send nothing, before the
reply starts and in the middle of it. It is silence, not duration: any byte counts, and a turn may run for hours.
`AGENT_STALL_TIMEOUT_MS` is the same watch one level up (default 330000, never less than silence plus 30 s). After a
silence the call is made once more, then the person is told. Waits that OpenBot runs itself (tools, approvals) are not
counted.

**Mid-stream errors.** A stream can start with HTTP 200 and then send an error. OpenBot reads the status from the
error body. If the answer had begun, it keeps the words so far and sends a "continue from where you stopped,
do not repeat" message instead of the first request.

**Giving up.** When the tries run out, or the error needs the person, the run stops and the person gets a plain
message (with a "Carry on" button for a stall). Overloads (529) can move to a fallback model after 3 in a row. Never
on a 429.

## What kmalu did before this change

- The router (`src/router/router.ts`) reacted to the final error of a turn: it marked the model as cooling down for
  `cooldown_minutes` (or the vendor's `retryAfterMs`, if longer) and switched at the next turn edge. It never
  retried on the same model, so one short throttle moved an agent to a worse model for 15 minutes.
- `willRetry` errors were ignored by the router (the backend is retrying itself). Good.
- No silence timeout. `timeout` existed as a reason but nothing produced it.
- A mid-stream error was treated like any other final error.
- "3 bad tool calls in a row" (plan, section 4) was not built.
- Error mapping in the adapters read the status first: a usage limit sent as a 5xx or 429 was `other` or
  `rate_limit`. A 5xx was `other`.

## Gaps and what we did

| Gap | What we did |
|---|---|
| No same-model retry | `runTurn()` in `src/router/retry.ts` retries on the same model: `rate_limit` 3 times, `crash` 2 times (needs a `restart` function), `timeout` once. Backoff 500 ms to 32 s with 25% jitter. |
| `retryAfterMs` | Used as the wait. If it is over 60 s we do not wait; the error goes straight to the router, which already uses it as the cooldown. |
| `willRetry` | Passed through. Not counted as a try. |
| No silence timeout | `silenceMs` (default 300 000). No event for that long: `interrupt()`, then a `timeout` error. One carry-on retry with a "continue" message. If the stream does not end after the interrupt (5 s), it needs `restart`. The watch is off while a tool call has no result yet, because the CLI runs the tool and the model is waiting, not silent. `0` turns it off. |
| Mid-stream errors | If any text or tool event came before the error, the retry sends a "carry on, do not repeat" message and not the first input. Tool work already done is not run again. |
| Words before status | The opencode adapter now maps "usage limit", "insufficient quota", "spend limit" to `quota` before it looks at the status. 5xx, 408, 529 and "overloaded" map to `rate_limit` (a passing failure). Claude `server_error` and `overloaded` and Codex `serverOverloaded` do the same. Codex connection and disconnect codes map to `crash`. |
| Bad tool calls | Not counted. A failed or malformed tool call is normal (models, Claude most of all, send many and recover from the error). It was counted until 2026.12.23, and it moved good agents to worse models or stopped them. |
| Notices | A same-model retry gives one `warning` event: `kmalu: w1 Sonnet rate-limit, retrying in 2s (1/3)`. A switch still gives its one line. |

Rules that did not change: switch only between turns; 15 minute cooldown; back to the first model after it; every
switch is logged with one line. A content refusal has no cooldown (see "Content refusals").

## Content refusals

Sometimes a model is healthy but will not do this one piece of work. Its safety filter refused the content. An
example: OpenAI answers a security validation task with "This content was flagged for possible cybersecurity risk".
A cooldown would be wrong here: the model works for every other agent.

**What counts.** The reason is `content_refused`. The notice says "refused the content".
- Codex: the codexErrorInfo codes `cyberPolicy` and `bioPolicy`. Without such a code, the words "flagged for possible
  ... risk", "cyber_policy" or "content was flagged".
- OpenCode: ACP `stopReason: "refusal"` ("Prompt refused"). A region or account refusal stays `refused`, with a
  normal cooldown.
- Claude: `stop_reason: "refusal"` on the assistant message. The words name the category if the CLI sends one
  (`stop_details.category`).

**What the router does.** No global cooldown. The model is blocked for that agent only. The agent switches at its
next turn edge, like for any failure:
`kmalu: w1 Astra refused the content (This content was flagged for possible cybersecurity risk.), now Opus for this task`.
Other agents keep the model. Same-model retry does not retry a content refusal.

**How long.** For the agent's current task. The block clears when:
- the agent gets a new task (a new agent; a task id used again also starts clean);
- a worker or reviewer gets its first new prompt after it sent a `report` of kind `done` (a follow-up such as "make
  these changes"). The daemon marks the agent at the bus `report` event; `AgentRunner.turn` clears the block when the
  next prompt starts. The retry on the next model inside the same turn does not count as a new prompt;
- the orchestrator (it has no task) gets a new message from the user.

After a clear the agent starts again on the first model of its chain:
`kmalu: w1 Opus task done, now Astra`. If that model refuses again, the same fallback happens again. If every model
of the chain refused, it is the normal "no model left" path.

**Restarts.** The blocks and the done mark are kept in `daemon-state.json` with the agent (field `refused`). A
restart in the middle of a task keeps them. They are not in `router-state.json`, because they belong to one agent's
task and go away with it.

## How the daemon uses it

```ts
const plan = router.beforeTurn(agent);                 // turn edge: pick the model
for await (const e of runTurn(backend, input, { label: "w1 Sonnet", restart })) {
  if (e.type === "error") router.fail(agent, e);       // only the final error arrives here
  show(e);
}
```

## Not done on purpose

- A try count for each kind of server error, or the "unreached" proxy statuses. Our backends are CLIs, so they do
  not give us raw HTTP statuses. The adapters sort the error before it reaches us.
- A fallback after 3 overloads in a row. The router's cooldown already does this after the retries run out.
- The silence limits and retry counts are not in the config file yet. They are options of `runTurn()`
  (`RetryPolicy`). Move them to `models.toml` when the daemon needs to change them.
- A hung tool (no result for hours) is not caught by the silence watch. The daemon owns a tool timeout (`docs/daemon.md`).
