#!/usr/bin/env bun
// Replay the JSON lines in docs/spike. Only synthetic credentials reach this fixture.
import { strict as assert } from "node:assert";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
const args = Bun.argv.slice(2);
const goCache = process.env.TEST_GO_CACHE;
if (goCache) {
  assert.equal(process.env.GOCACHE, goCache);
  assert.equal(process.env.TMPDIR, process.env.TMP);
  assert.equal(process.env.TMPDIR, process.env.TEMP);
  assert.equal(process.env.GOTMPDIR, process.env.TMPDIR);
  if (process.env.TEST_GO_ENV) {
    assert.equal(process.env.GOMODCACHE, "/unchanged");
    assert.equal(process.env.GOFLAGS, "-v");
  }
  writeFileSync(goCache + "/probe", "ok");
  writeFileSync(process.env.TMPDIR + "/probe", "ok");
}
if (process.env.TEST_ARGV_FILE) await Bun.write(process.env.TEST_ARGV_FILE, JSON.stringify(args));
const flag = (name: string) => args[args.indexOf(name) + 1]!;
const send = (frame: object) => console.log(JSON.stringify(frame));
const notify = (method: string, params: object) => send({ method, params });
const sessionId = "saved";
let promptId = 0;
let approvals = 0;
const finish = (status = "completed") => notify("turn/completed", { turn: { status } });
const update = (update: object) => notify("session/update", { sessionId, update });
// Usage turns: shapes copied from real CLI output (docs/daemon.md, "Model usage"). Totals run over the session.
let usageTurns = 0;
const codexTotal = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };

if (process.env.TEST_GRANT_CLI) {
  // A native tool invoking a shell should inherit the marker independently of MCP.
  assert.equal(process.env.KMALU_AGENT, "demo");
  assert.equal(process.env.KMALU_ROLE, "worker");
  for (const action of ["grant", "revoke"]) {
    const probe: Bun.SyncSubprocess = Bun.spawnSync(["/bin/sh", "-c", 'exec "$@"', "shell", process.execPath,
      process.env.TEST_GRANT_CLI, action, "demo", "admin"], { timeout: 3000 });
    assert.equal(probe.exitCode, 1);
    assert(probe.stderr?.toString().includes("KMALU_AGENT"));
  }
}
if (process.env.TEST_DEST) {
  assert.equal(process.env[process.env.TEST_DEST], "fixture");
  assert.equal(process.env.TEST_SOURCE, undefined);
}
if (process.env.TEST_STUCK) {
  send({ type: "stream_event", event: { delta: { type: "text_delta", text: "ready" } } });
  await Bun.sleep(30000);
}
if (args[0] === "auth") {
  console.log("OpenCode Go");
  process.exit(0);
}
for await (const line of console) {
  const { method, params: p, id, result, type, message, request_id } = JSON.parse(line);
  const reply = (result: object) => send({ id, result });
  if (type === "user") {
    if (process.env.TEST_ROLE === "worker") {
      assert(!args.includes("--tools"));
      assert(!args.includes("--restricted"), "workers need Bash: --restricted removes it");
      if (process.env.TEST_READ_ONLY) {
        // A read-only worker: no edit tools, always sandboxed (even with TEST_SANDBOX=off), no folder granted.
        assert.equal(flag("--permission-mode"), "acceptEdits");
        assert.equal(flag("--disallowedTools"), "Edit,Write,NotebookEdit");
        const { sandbox, permissions } = JSON.parse(flag("--settings"));
        assert.equal(permissions, undefined);
        assert.deepEqual({ ...sandbox, network: undefined }, {
          enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
          enableWeakerNetworkIsolation: true,
          filesystem: { allowWrite: [], denyWrite: JSON.parse(process.env.TEST_DENY_WRITE!) }, network: undefined,
        });
        for (const host of ["github.com", ...JSON.parse(process.env.TEST_HOSTS ?? "[]")])
          assert(sandbox.network.allowedDomains.includes(host), host);
      } else if (process.env.TEST_SANDBOX === "off") {
        assert(!args.includes("--disallowedTools"));
        assert.equal(flag("--permission-mode"), "bypassPermissions");
        assert(!args.includes("--settings"));
      } else {
        assert.equal(flag("--permission-mode"), "acceptEdits");
        const { sandbox, permissions } = JSON.parse(flag("--settings"));
        const writable = JSON.parse(process.env.TEST_WRITABLE ?? "[]");
        if (goCache) {
          const temp = process.env.TMPDIR!;
          assert.equal(temp, process.env.CLAUDE_CODE_TMPDIR);
          writable.push(goCache, ...new Set([temp, realpathSync(temp)]));
        } else assert.equal(permissions, undefined);
        assert.deepEqual({ ...sandbox, network: undefined }, {
          enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
          enableWeakerNetworkIsolation: true,
          filesystem: { allowWrite: writable }, network: undefined,
        });
        for (const host of ["github.com", "registry.npmjs.org", "pypi.org", ...JSON.parse(process.env.TEST_HOSTS ?? "[]")])
          assert(sandbox.network.allowedDomains.includes(host), host);
        const sockets: string[] = sandbox.network.allowUnixSockets;
        if (process.env.TEST_SOCKET) assert(sockets.includes(process.env.TEST_SOCKET));
        assert(sockets.includes(goCache ? process.env.TMPDIR! : `/tmp/claude-${process.getuid!()}`));
        assert(sockets.every(s => s.length > 5 && !s.includes(".ssh")));
      }
    } else if (process.env.TEST_ROLE === "reviewer") {
      assert(args.includes("--restricted"));
      assert.equal(flag("--tools"), "Read,Glob,Grep,Bash");
      assert.equal(flag("--permission-mode"), "dontAsk");
      // Bash runs only inside the sandbox: no writes to the folder, no network.
      const sandbox = JSON.parse(flag("--settings")).sandbox;
      assert.equal(sandbox.allowUnsandboxedCommands, false);
      assert.deepEqual(sandbox.filesystem.allowWrite, []);
      assert(sandbox.filesystem.denyWrite.length > 0);
      assert.deepEqual(sandbox.network.allowedDomains, []);
    } else if (process.env.TEST_ORCH_FULL) {
      // Full access: a normal CLI session. No tool allowlist, not restricted, nothing to ask; kmalu's MCP tools stay.
      assert(!args.includes("--tools") && !args.includes("--restricted") && !args.includes("--settings"));
      assert.equal(flag("--permission-mode"), "bypassPermissions");
      assert(JSON.parse(flag("--mcp-config")).mcpServers.test);
      // Connectors on: the owner's MCP servers and claude.ai connectors stay. Off: only kmalu's.
      assert.equal(args.includes("--strict-mcp-config"), !process.env.TEST_CONNECTORS);
    } else {
      assert(args.includes("--strict-mcp-config"));
      assert.equal(flag("--tools"), "");
      assert(args.includes("--restricted"));
      assert.equal(flag("--allowedTools"), "mcp__test");
      assert.equal(flag("--permission-mode"), "dontAsk");
    }
    const sid = flag(args.includes("--resume") ? "--resume" : "--session-id");
    send({ type: "system", subtype: "init", model: "model", tools: process.env.TEST_ORCH_FULL ? ["Bash", "Read", "Edit", "mcp__test__ping"] : ["mcp__test__ping"], session_id: sid });
    if (message.content === "wait") {
      send({ type: "stream_event", event: { delta: { type: "text_delta", text: "start" } } });
      continue;
    }
    if (message.content === "approve") {
      // A permission prompt: the answer comes back as a control_response and finishes the turn.
      assert.equal(flag("--permission-prompt-tool"), "stdio");
      send({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__mail__reply", input: { body: "hi" } }] } });
      send({ type: "control_request", request_id: "p1", request: { subtype: "can_use_tool", tool_name: "mcp__mail__reply",
        input: { body: "hi" }, decision_reason: "Your organization requires approval for this tool", tool_use_id: "t1" } });
      continue;
    }
    if (message.content === "refusal") {
      // The model refused the content: stop_reason "refusal" on the assistant frame.
      send({ type: "assistant", message: { stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] } });
      send({ type: "result", is_error: false });
      continue;
    }
    if (message.content === "limits") {
      send({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 2000000000, rateLimitType: "seven_day",
        unifiedWindows: { five_hour: { utilization: 0.125, resetsAt: 1900000000, status: "allowed" }, seven_day: { utilization: 0.01, resetsAt: 2000000000, status: "allowed" } } } });
      send({ type: "result", is_error: false });
      continue;
    }
    if (message.content === "usage") {
      usageTurns++;
      const tokens = { input_tokens: 2, output_tokens: 93, cache_read_input_tokens: 25450, cache_creation_input_tokens: 10678 };
      send({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.0025 * usageTurns, stop_reason: "end_turn",
        usage: { ...tokens, output_tokens_details: { thinking_tokens: 83 }, iterations: [
          { input_tokens: 1, output_tokens: 40, cache_read_input_tokens: 12032, cache_creation_input_tokens: 5000, type: "message" },
          { input_tokens: 1, output_tokens: 53, cache_read_input_tokens: 13418, cache_creation_input_tokens: 5678, type: "message" },
        ] },
        model_usage_since_last_result: { "claude-haiku-5-5": { inputTokens: 2, outputTokens: 93, costUSD: 0.0024368, costBasis: "list" } } });
      continue;
    }
    if (message.content === "ok") {
      send({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning" } });
      send({ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "ping", input: {} }] } });
      send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "1", content: "pong" }] } });
    } else {
      send({ type: "assistant", error: message.content });
      if (message.content === "quota")
        send({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now()/1000) + 60 } });
    }
    send({ type: "result", is_error: message.content !== "ok" });
  } else if (type === "control_response") {
    const r = JSON.parse(line).response;
    assert.equal(r.request_id, "p1");
    const allowed = r.response.behavior === "allow";
    if (allowed) assert.deepEqual(r.response.updatedInput, { body: "hi" });
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: allowed ? "sent" : r.response.message, is_error: !allowed }] } });
    send({ type: "result", is_error: false });
  } else if (type === "control_request") {
    send({ type: "control_response", response: { request_id, subtype: "success" } });
    send({ type: "result", subtype: "error_during_execution", is_error: true });
  } else if (result?.outcome) {
    // OpenCode permission answer: full access allows, every other role declines.
    if (process.env.TEST_ORCH_FULL) assert.deepEqual(result.outcome, { outcome: "selected", optionId: "yes" });
    else assert.deepEqual(result.outcome, { outcome: "cancelled" });
    send({ id: promptId, result: { stopReason: "end_turn" } });
  } else if (result) {
    assert.equal(result.decision, "decline");
    const item = { type: id, id, status: "declined" };
    notify("item/completed", { item });
    if (++approvals === 2) finish();
  } else switch (method) {
    case "initialize": reply({}); break;
    case "account/read": reply({ account: { type: "chatgpt" } }); break;
    case "account/rateLimits/read": reply({ rateLimits: { primary: { usedPercent: 100, resetsAt: 2000000000 } } }); break;
    case "thread/resume":
    case "thread/start":
      assert.equal(p.threadId, method === "thread/resume" ? sessionId : undefined);
      if (process.env.TEST_ROLE === "worker" && process.env.TEST_READ_ONLY) {
        assert.equal(p.sandbox, "read-only");
        assert.equal(p.approvalPolicy, "never");
        assert(!args.includes("shell_tool"));
        assert.equal(p.config.sandbox_workspace_write, undefined);
        reply({ thread: { id: sessionId }, model: p.model, sandbox: { type: "readOnly" } });
        break;
      }
      if (process.env.TEST_ROLE === "worker" && p.sandbox === "danger-full-access") {
        assert(!args.includes("shell_tool"));
        assert.equal(p.config.sandbox_workspace_write, undefined);
        reply({ thread: { id: sessionId }, model: p.model, sandbox: { type: "dangerFullAccess" } });
        break;
      }
      if (process.env.TEST_ROLE === "worker") {
        assert.equal(p.sandbox, "workspace-write");
        assert(!args.includes("shell_tool"));
        const roots = JSON.parse(process.env.TEST_WRITABLE ?? "[]");
        assert.deepEqual(p.config.sandbox_workspace_write, { writable_roots: roots, network_access: true });
        // TEST_DROP: a Codex that ignores the extra folder must be refused by the adapter.
        const writableRoots = process.env.TEST_DROP ? [p.cwd] : [p.cwd, ...roots];
        reply({ thread: { id: sessionId }, model: p.model, sandbox: { type: "workspaceWrite", writableRoots, networkAccess: true } });
        break;
      }
      if (process.env.TEST_ORCH_FULL) {
        assert.equal(p.approvalPolicy, "never");
        assert.equal(p.sandbox, "danger-full-access");
        assert(!args.includes("shell_tool") && !args.includes("unified_exec"), "full access keeps the shell and patch tools");
        assert(args.includes("multi_agent"));
        if (process.env.TEST_CONNECTORS) {
          // The owner's MCP servers and apps stay: no empty table, apps on, kmalu's server added by a dotted key.
          assert(!args.includes("apps") && !args.includes("mcp_servers={}"));
          assert.equal(p.config.mcp_servers, undefined);
          assert(p.config["mcp_servers.test"].required);
        } else {
          assert(args.includes("apps") && args.includes("mcp_servers={}"));
          assert(p.config.mcp_servers.test.required);
        }
        reply({ thread: { id: sessionId }, model: p.model, sandbox: { type: "dangerFullAccess" } });
        break;
      }
      if (process.env.TEST_ROLE === "reviewer") {
        // A reviewer reads files and runs git through the shell, inside the read-only sandbox, with no approvals.
        assert.equal(p.approvalPolicy, "never");
        assert.equal(p.sandbox, "read-only");
        assert(!args.includes("shell_tool") && !args.includes("unified_exec"), "a reviewer keeps the shell");
        assert(args.includes("multi_agent") && args.includes("apps"));
        assert.equal(p.config.sandbox_workspace_write, undefined);
        reply({ thread: { id: sessionId }, model: p.model, sandbox: { type: "readOnly" } });
        break;
      }
      assert.equal(p.approvalPolicy, "on-request");
      assert.equal(p.sandbox, "read-only");
      assert(args.includes("shell_tool") && args.includes("unified_exec"));
      reply({ thread: { id: sessionId }, model: p.model, sandbox: { type: "readOnly" } });
      break;
    case "turn/start": {
      reply({ turn: { id: "turn" } });
      const text = p.input[0].text;
      if (text === "edit") {
        for (const type of ["fileChange", "commandExecution"]) {
          notify("item/started", { item: { type, id: type } });
          send({ method: "item/" + type + "/requestApproval", params: { itemId: type }, id: type });
        }
      } else if (text === "usage") {
        // Two model requests in one turn: `last` is one request, `total` the whole thread.
        for (const last of [
          { totalTokens: 10528, inputTokens: 10523, cachedInputTokens: 9216, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
          { totalTokens: 11040, inputTokens: 11000, cachedInputTokens: 10500, cacheWriteInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 12 },
        ]) {
          for (const k of Object.keys(codexTotal) as (keyof typeof codexTotal)[]) codexTotal[k] += last[k];
          notify("thread/tokenUsage/updated", { threadId: sessionId, turnId: "turn", tokenUsage: { total: { ...codexTotal }, last, modelContextWindow: 475000 } });
        }
        finish();
      } else if (text === "plan") {
        notify("turn/plan/updated", { threadId: sessionId, turnId: "turn", explanation: null, plan: [{ step: "Read", status: "completed" }, { step: "Write", status: "inProgress" }] });
        notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 2000000000 }, secondary: null } });
        notify("account/rateLimits/updated", { rateLimits: { limitId: "other", primary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: 2000000000 }, secondary: null } });
        finish();
      } else if (text === "wait") notify("item/agentMessage/delta", { delta: "start" });
      else if (text === "crash") process.exit(1);
      else if (text === "flagged") {
        // A content refusal with no specific code: only the words say what it is.
        notify("error", { error: { message: "This content was flagged for possible cybersecurity risk.", codexErrorInfo: "other" }, willRetry: false });
        finish("failed");
      } else {
        notify("error", { error: { codexErrorInfo: "rateLimitExceeded" }, willRetry: true });
        notify("error", { error: { codexErrorInfo: text }, willRetry: false });
        finish("failed");
      }
      break;
    }
    case "turn/interrupt":
      assert.equal(p.turnId, "turn");
      reply({});
      finish("interrupted");
      break;
    case "session/new": reply({ sessionId }); break;
    case "session/load":
      assert.equal(p.sessionId, sessionId);
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "history" } });
      reply({});
      break;
    case "session/set_config_option": {
      const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT!);
      if (process.env.TEST_ROLE === "worker") {
        // Probe the real sandbox (or its absence for an admin grant).
        for (const [path, allowed] of Object.entries(JSON.parse(process.env.TEST_PROBES ?? "{}"))) {
          let wrote = false;
          try { writeFileSync(path, "probe"); wrote = true; } catch {}
          assert.equal(wrote, allowed);
        }
        const write = () => { try { writeFileSync("probe", "x"); return true; } catch { return false; } };
        if (process.env.TEST_READ_ONLY) {
          assert.deepEqual(cfg.agent.build.tools, { edit: false, write: false, patch: false });
          assert.deepEqual(cfg.agent.build.permission, { edit: "deny" });
          assert.equal(write(), false);
        } else {
          assert.equal(cfg.agent.build.tools, undefined);
          assert.equal(cfg.agent.build.permission, undefined);
          assert.equal(write(), true);
        }
        reply({});
        break;
      }
      if (process.env.TEST_ROLE === "reviewer") {
        // Read tools and the shell, in the sandbox: the folder is not writable.
        assert.deepEqual(cfg.agent.build.tools, { "*": false, read: true, glob: true, grep: true, list: true, bash: true, "test_*": true });
        let wrote = false;
        try { writeFileSync("probe", "x"); wrote = true; } catch {}
        assert.equal(wrote, false);
        reply({});
        break;
      }
      if (process.env.TEST_ORCH_FULL) {
        // Full access: every normal tool, and no sandbox (a write outside the working folder works).
        assert.equal(cfg.agent.build.tools, undefined);
        assert.equal(cfg.agent.build.permission, undefined);
        const probe = process.cwd() + "-full-probe";
        writeFileSync(probe, "x");
        rmSync(probe);
        reply({});
        break;
      }
      assert.deepEqual(cfg.agent.build.tools, { "*": false, "test_*": true });
      if (p.value === "openrouter/test/model")
        assert.deepEqual(cfg.provider.openrouter.models["test/model"].options.provider,
          { zdr: true, data_collection: "deny", require_parameters: true });
      reply({});
      break;
    }
    case "session/prompt": {
      promptId = id;
      const text = p.prompt[0].text;
      if (text === "wait") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "start" } });
      else if (text === "perm") {
        send({ jsonrpc: "2.0", id: "perm", method: "session/request_permission", params: { options: [
          { kind: "allow_always", optionId: "always" }, { kind: "reject_once", optionId: "no" }, { kind: "allow_once", optionId: "yes" },
        ] } });
      } else if (text === "refusal") reply({ stopReason: "refusal" });
      else if (text === "usage") {
        usageTurns++;
        update({ sessionUpdate: "usage_update", used: 602, size: 1000000, cost: { amount: process.env.TEST_GO_COST ? 0 : [0.002, 0.005][usageTurns - 1] ?? 0.005, currency: "USD" } });
        reply({ stopReason: "end_turn", usage: { inputTokens: 586, outputTokens: 3, totalTokens: 1102, thoughtTokens: 13, cachedReadTokens: 500 }, _meta: {} });
      }
      else if (text === "ok") {
        update({ sessionUpdate: "tool_call", toolCallId: "1", title: "execute", rawInput: {} });
        update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed", rawOutput: "pong" });
        reply({ stopReason: "end_turn" });
      } else send({ id, error: { code: -32000, message: text, data: {
        statusCode: Number(text) || 400, headers: { "Retry-After": "5" },
      } } });
      break;
    }
    case "session/cancel": send({ id: promptId, result: { stopReason: "cancelled" } }); break;
  }
}
