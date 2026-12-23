# Claude stream-json spike

Claude Code 2.1.357, Bun 1.5.0. All three models returned pong with time and recorded done on each of three turns. Direct CLI streams covered the controls and role selection without an SDK wrapper.

## Current check

The original benchmark drivers were retired. [Adapter](../../src/backend/claude.ts) and [fixture tests](../../src/backend/adapters.test.ts) cover the wire protocol. Run `bun test src` offline. For one live MCP ping per backend, run the following manually with CLI logins. Use an OpenRouter model ID and set `OPENROUTER_API_KEY` to check that route instead of Go.

```sh
bun scripts/live-check.ts gpt-6.2-sol claude-sonnet-5-5 opencode-go/glm-5.3-flash
```

| Model | First text in ms | Median | Turn in ms | Median |
|---|---|---:|---|---:|
| claude-opus-5-5 | 3764, 4924, 3178 | 3764 | 3772, 4932, 3186 | 3772 |
| claude-sonnet-5-5 | 2853, 2206, 2256 | 2256 | 2865, 2215, 2265 | 2265 |
| claude-haiku-5-5 | 3189, 1739, 2753 | 2753 | 3213, 1750, 2761 | 2761 |

Three consecutive sends per process. The runner measured from writing the user frame to first nonempty stream_event with event.delta.type=text_delta and to result. The first send includes CLI initialization. Here visible text was typically OK after tool calls, so avoid comparing directly to a pre-tool Codex delta. Arguments and results stream to stdout. Reports persist under the printed ignored run directory.

## Wire and roles

The driver launched the following with absolute paths and selected model substituted.

```sh
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages --model claude-sonnet-5-5 --restricted --strict-mcp-config \
  --mcp-config '{"mcpServers":{"spike":{"command":"<bun>","args":["<absolute mcp-ping/index.ts>","<run>/reports.jsonl"]}}}' \
  --tools "" --permission-mode dontAsk --allowedTools mcp__spike__ping,mcp__spike__report
```

Keep stdin open and write one JSON object per line. The second example cancels an active turn.

```jsonl
{"type":"user","message":{"role":"user","content":"Call ping, then call report with type done and text pong. Reply OK."}}
{"type":"control_request","request_id":"<uuid>","request":{"subtype":"interrupt"}}
```

- Orchestrator worked here. system/init listed exactly the two MCP tools. Sonnet could neither execute pwd nor create probe.txt. The empty tools list removes built-ins, strict MCP config filters servers and allowedTools preapproves calls. Check the effective list on every init since managed settings can apply.
- Worker keeps the same flags except use `--tools Bash,Read,Write,Edit --allowedTools mcp__spike__ping,mcp__spike__report,Bash,Read,Write,Edit` and add `--settings '{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false}}'`. Sonnet ran pwd, created marker.txt via Write and called both tools. This requests fail-closed [shell sandboxing](https://code.claude.com/docs/en/sandboxing). File tools have restricted-mode path controls. The probe checked successful work inside the directory, not OS containment or MCP subprocess isolation.
- After each result, send another user line. Sonnet remembered a code word. During counting, interrupt after first text received control_response success and result with is_error=true and subtype error_during_execution. Correlate the request ID and pending cancellation before classifying this as interrupted. Close stdin, wait for exit and launch in the same cwd with the same flags plus `--resume <session_id>` from init. The new process returned the same ID and recalled the code word.

## Backend contract

start(options, savedId?) launches the CLI and validates model, session_id and tools at first init. Serialize send(text) and emit text deltas, assistant message.content tool_use blocks, user tool_result blocks matched by tool_use_id, then one terminal event. interrupt() sends the control frame and drains through result before new input. stop() closes stdin with a bounded wait. health() can check `claude auth status` exit status and cache rate events, treating absent quota as unknown.

Error types from [Claude Agent SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript) and @anthropic-ai/claude-agent-sdk 0.3.357 sdk.d.ts, without exhausting quota or logging out. Inspect assistant.error for authentication_failed, rate_limit or billing_error. A rate_limit_event carries rate_limit_info.status (allowed, allowed_warning or rejected), optional rateLimitType and resetsAt. Use rejected plus the window for subscription exhaustion. A warning alone should keep the session live. Preserve result.errors and process exit separately when no typed cause arrives.

## Adapter choices

The adapter supplies a UUID via `--session-id` for new sessions and checks init on the first turn. It preapproves the named MCP servers. Workers keep default permission handling and require the shell sandbox. Reviewers get Read, Glob and Grep. API-key sessions use [ANTHROPIC_API_KEY](https://code.claude.com/docs/en/env-vars).
