# Codex app-server spike

Codex CLI 0.179.0, Bun 1.5.0. Both models completed ping followed by report on all three turns. Each report appended a done record. Use this path for workers. **Native MCP mode did not demonstrate a strict tools-only orchestrator.**

## Current check

The original benchmark drivers were retired. [Adapter](../../src/backend/codex.ts) and [fixture tests](../../src/backend/adapters.test.ts) cover the wire protocol. Run `bun test src` offline. For one live MCP ping per backend, run the following manually with CLI logins. Use an OpenRouter model ID and set `OPENROUTER_API_KEY` to check that route instead of Go.

```sh
bun scripts/live-check.ts gpt-6.2-sol claude-sonnet-5-5 opencode-go/glm-5.3-flash
```

| Model | First text in ms | Median | Turn in ms | Median |
|---|---|---:|---|---:|
| gpt-6.2-sol | 2018, 1182, 1030 | 1182 | 5818, 4575, 3404 | 4575 |
| gpt-6.3-astra | 3456, 3761, 2018 | 3456 | 9597, 6672, 6194 | 6672 |

Three sequential sends in one thread, from writing turn/start to first nonempty agentMessage delta and to turn/completed. First visible token can be commentary before tools. Startup and thread creation excluded. Prompt was “Call ping, then call report with type done and text pong. Reply OK.”

## Wire and roles

Launch `codex app-server --stdio -c 'mcp_servers={}' --disable apps --disable multi_agent --disable shell_tool --disable unified_exec`. Send one JSON object per line, replacing paths, model and IDs. Wait for each RPC reply by id. Observe notifications throughout.

```jsonl
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"spike","version":"1"}}}
{"method":"initialized"}
{"id":2,"method":"thread/start","params":{"cwd":"<run>","model":"gpt-6.2-sol","approvalPolicy":"never","sandbox":"read-only","config":{"web_search":"disabled","mcp_servers":{"spike":{"command":"<bun>","args":["<absolute mcp-ping/index.ts>","<run>/reports.jsonl"],"required":true,"default_tools_approval_mode":"approve"}}}}}
{"id":3,"method":"turn/start","params":{"threadId":"<result.thread.id>","input":[{"type":"text","text":"Call ping, then call report with type done and text pong. Reply OK."}]}}
{"id":4,"method":"turn/interrupt","params":{"threadId":"<thread>","turnId":"<active turn>"}}
```

- With approvalPolicy never alone, both calls failed while the turn still completed. Explicit approval on this trusted server fixed it. Inspect item/started and item/completed with item.type=mcpToolCall, tool, arguments and status. Stream item/agentMessage/delta.
- The shell probe found no shell and no file appeared. The model reported seeing apply_patch and a rejected write. Read-only limits effects. The flags do not prove an exhaustive allowlist or exclude every inherited plugin. Do not rely on them for strict isolation. Generated ThreadStartParams also offers experimental isolatedDynamicTools for ephemeral threads without inherited MCP or built-ins. A host bridge to MCP would need separate testing and host-managed history.
- Worker omits the last two disable pairs and sets sandbox to workspace-write. The reply confirmed workspaceWrite. Observed completed commandExecution (pwd), fileChange (verified marker.txt), ping and report. Treat MCP subprocesses as trusted separately from the command sandbox.
- After turn/completed send another turn/start on the same thread. Sol recalled a code word. Interrupting a count on the first delta yielded turn/completed with status interrupted. After closing stdin and restarting, initialize again and replace thread/start above with thread/resume, adding threadId to the same params. Same thread ID and correct code word after restart.

## Backend contract

Use start(options, savedId?) to validate returned model, sandbox and thread ID. Serialize send(text) as an async stream of text, tool start/result, error and terminal events. Track the active turn ID for interrupt() and await its terminal event before delivering queued input. stop() closes stdin, waits for exit and kills on timeout. For health() use account/read and account/rateLimits/read after initialization, retaining unknown for missing limits.

Error mapping comes from `codex app-server generate-ts --experimental --out <dir>` (v2 ErrorNotification, TurnError and CodexErrorInfo) and the [app-server protocol](https://developers.openai.com/codex/app-server/). No deliberate quota exhaustion or logout. Check error.params.error.codexErrorInfo on the notification (wire method error, params.willRetry) and params.turn.error on failure. Map rateLimitExceeded to throttling, usageLimitExceeded and spend-limit variants to quota, unauthorized to login failure. Keep RPC errors and process exit separate. Defer fallback while the CLI retries.

## Adapter choices

For orchestrators and reviewers the adapter disables shell tools, requests read-only access and sets approval policy to `on-request`. It declines file and command approvals and reports a failed tool result. The CLI may still display apply_patch. Workers default to workspace-write. The optional second constructor argument selects danger-full-access explicitly.

API-key sessions use an [environment-backed provider](https://developers.openai.com/codex/config-advanced/) with `OPENAI_API_KEY` for the Responses API. The [single-run CODEX_API_KEY examples](https://developers.openai.com/codex/noninteractive/) cover other commands. Health checks verify account and usage windows for login sessions. Key presence alone cannot establish remaining quota.
