# Spike: opencode backend (`opencode acp`)

Measured 2026-12-23 with opencode v2.5.1.

## Current check

The original benchmark drivers were retired. [Adapter](../../src/backend/opencode.ts) and [fixture tests](../../src/backend/adapters.test.ts) cover the wire protocol. Run `bun test src` offline. For one live MCP ping per backend, run the following manually with CLI logins. Use an OpenRouter model ID and set `OPENROUTER_API_KEY` to check that route instead of Go.

```sh
bun scripts/live-check.ts gpt-6.2-sol claude-sonnet-5-5 opencode-go/glm-5.3-flash
```

## Result: tools over MCP

Prompt: "Call the tool ping, then call report with type done and text ok." Session created with our MCP server in `session/new` `mcpServers`.

| Model | Result |
|---|---|
| `opencode-go/deepseek-v4.1-flash` | ping + report OK |
| `opencode-go/glm-5.3-flash` | ping + report OK |
| `opencode-go/grok-4.7` | ping + report OK. Answers from here (EU). 1 run only (3 model steps) |
| `opencode-go/deepseek-v4-pro` | **Refused, HTTP 400**: "This OpenCode Go model is hosted outside Europe and the United States. Turn on "Allow models hosted in China" ... (privacy/regions setting in the console)". Account setting, not a code problem. Not tested after that. |
| `openrouter/deepseek/deepseek-v4.1-flash` | ping + report OK, with routing options below |

Unsure: the Go docs say V4.1 Flash also needs the "Global" region, but it worked here without the China switch.

## Protocol notes (ACP, JSON lines on stdio)

- `initialize` (protocolVersion 1). Agent has `loadSession`, `resume`, `fork`, `close`, `list`. MCP: stdio and http, no sse.
- `session/new {cwd, mcpServers:[{name, command, args, env:[{name,value}]}]}`. It returns `configOptions`; the model is one of them.
- Choose model per session: `session/set_config_option {sessionId, configId:"model", value:"opencode-go/<slug>"}`. No global config change needed.
- Events: `session/update` with `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update`.
- MCP tool calls show as title `execute`, kind `other`, empty `rawInput`. The tool name is not in the event. Model-side name is `tools.<server>.<tool>` or `<server>_<tool>`. To know which tool ran, log it in our own MCP server (`KMALU_CALL_LOG`).
- No permission requests came for MCP tools or for shell in default mode.

## Timing (3 runs, median, tiny prompt, includes 2 tool calls)

| Model | First output (ms) | Whole turn (ms) |
|---|---|---|
| `opencode-go/deepseek-v4.1-flash` | 3550 (3550, 3745, 2121) | 12041 (11852, 38474, 12041) |
| `opencode-go/glm-5.3-flash` | 1348 (1696, 1348, 1199) | 7303 (6441, 9863, 7303) |
| `openrouter/deepseek/deepseek-v4.1-flash` (1 run) | 960 | 4544 |

"First output" = first message, thought or tool event after `session/prompt`. One DeepSeek Go run took 38 s (outlier).

## Lifecycle

- **Interrupt**: `session/cancel` (notification). The pending `session/prompt` returns `stopReason: "cancelled"` in about 10 ms. Works.
- **Input between turns**: another `session/prompt` on the same session keeps context. Works.
- **Input during a turn**: a second `session/prompt` is rejected: "Session already has an active ACP prompt". Use opencode's custom method `_session/steering {sessionId, prompt}` instead. It answers `{outcome:"injected"}`. In the test the model finished its current output first (counted to 300), then followed the new text. So steering lands at a step edge, not at once. For an `urgent` order: `session/cancel`, then a new `session/prompt`.
- **Resume after restart**: new process, `initialize`, `session/load {sessionId, cwd, mcpServers}`. History is replayed as updates, the model setting stays, and the next prompt remembers earlier turns. Works. Session ids persist in opencode's own store; kmalu should still keep its own transcript.

## Held to only our MCP tools

Default: the model has shell, edit, read, web and more. Project/inline config works per run with env `OPENCODE_CONFIG_CONTENT` (no global change):

```json
{"agent":{"build":{"tools":{"*":false,"kmalu_*":true}}}}
```

Tested: shell attempt fails ("no shell"), `ping` still works, file not created. The form `{"permission":{"*":"deny", ...}}` did NOT work (model got no tools, ping failed). The ACP session seems to use the `build` agent (unsure; check when a second agent is needed).

## As a worker (own tools + sandbox + our tools)

Own tools + our MCP tools: works in default config (shell created a file; both work together).
**Sandbox: none found.** Default mode ran shell with no permission request and no restriction. I found no sandbox option in opencode. Unsure. A worker would need an OS-level sandbox from kmalu (e.g. run `opencode acp` under a macOS sandbox profile or in a container) or a permission config that asks (then `session/request_permission` reaches kmalu). Not tested.

## OpenRouter through opencode

Works with the key in env `OPENROUTER_API_KEY` (never in a file in the repo). Routing options go in config for the model, via `OPENCODE_CONFIG_CONTENT`:

```json
{"provider":{"openrouter":{"models":{"deepseek/deepseek-v4.1-flash":{"options":{"provider":{"zdr":true,"data_collection":"deny","require_parameters":true}}}}}}}
```

Proof the options reach OpenRouter: adding `order:["no-such-host"], allow_fallbacks:false` gave HTTP 404 "No endpoints found ... Filter by Data Policy removed ...". Slugs checked in the public list: `deepseek/deepseek-v4.1-flash`, `z-ai/glm-5.3-flash`. `deepseek-v4-pro` slug seen: `deepseek/deepseek-v4-pro-0813` (unsure if the right one). A `:free` model test hit 429 and retried for 90 s (a slow failure).

## Errors seen or documented

- 400 `provider.invalid-request`: region/China switch (above).
- 404 `provider.invalid-request`: no endpoint matches routing (OpenRouter).
- 429 `provider.rate-limit` with `retryAfterMs: 5000` in `error.data`. opencode retries by itself (took 90 s).
- Out of credits / 5 h limit: not triggered. Docs: OpenRouter 402 "insufficient credits" with `metadata.limit_source`; OpenCode Go: usage status `rate-limited`, HTTP code for the limit not stated, 403 `EntitlementError` without subscription. See `docs/terms.md`.
- Grok: 1 run used. Allowance accounting per request vs per model step is unknown.

## Adapter choices

The adapter wraps workers in macOS sandbox-exec and fails closed elsewhere. It permits network access and limits file writes to the worktree, private temporary directory, OpenCode data, state and cache directories, and /dev/null. This does not isolate reads. MCP servers running as children inherit the sandbox. The [provider registry](https://models.dev/api.json) lists OPENCODE_API_KEY for Go and OPENROUTER_API_KEY for OpenRouter. Login health checks use the CLI's provider list. API-key health checks verify configuration only. Provider refusals and depleted balances are detected at prompt time.
