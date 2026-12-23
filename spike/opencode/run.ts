// Usage: bun opencode/run.ts <model> [--prompt "..."] [--out file.json]
// Drives `opencode acp` with the ping MCP server; records timing and tool calls.
import { AcpClient } from "./acp.ts";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const PROMPT = "Call the tool ping, then call report with type done and text ok. Then say finished.";

export async function runOnce(model: string, prompt = PROMPT, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kmalu-oc-"));
  const reportFile = join(dir, "reports.jsonl");
  const callLog = join(dir, "calls.jsonl");
  const c = new AcpClient(dir, ["acp"], env);
  const toolCalls: any[] = [];
  const perms: any[] = [];
  let firstChunkAt = 0, text = "";
  const t0 = () => performance.now();
  let start = 0;
  c.onNotify = (m, p) => {
    if (m !== "session/update") return;
    const u = p.update;
    if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") {
      if (!firstChunkAt) firstChunkAt = t0();
      if (u.sessionUpdate === "agent_message_chunk") text += u.content?.text ?? "";
    } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      if (!firstChunkAt) firstChunkAt = t0();
      toolCalls.push({ kind: u.sessionUpdate, id: u.toolCallId, title: u.title, status: u.status, raw: u.rawInput, meta: u._meta, k: u.kind });
    }
  };
  c.onRequest = (m, p) => {
    if (m === "session/request_permission") {
      perms.push(p.toolCall?.title);
      const allow = p.options.find((o: any) => o.kind === "allow_once") ?? p.options[0];
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    throw new Error("unsupported " + m);
  };
  await c.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "spike", version: "0" } });
  const s = await c.call("session/new", {
    cwd: dir,
    mcpServers: [{
      name: "kmalu", command: "bun", args: [resolve(import.meta.dir, "../mcp-ping-oc/server.ts")],
      env: [{ name: "KMALU_REPORT_FILE", value: reportFile }, { name: "KMALU_CALL_LOG", value: callLog }],
    }],
  });
  await c.call("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: model });
  start = t0();
  let stop: any, err: any;
  try {
    stop = await c.call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: prompt }] });
  } catch (e: any) { err = e.rpc ?? String(e); }
  const end = t0();
  const reports = existsSync(reportFile) ? readFileSync(reportFile, "utf8").trim().split("\n").filter(Boolean) : [];
  const calls = existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).tool) : [];
  c.kill();
  return {
    model, firstMs: firstChunkAt ? Math.round(firstChunkAt - start) : null, totalMs: Math.round(end - start),
    stopReason: stop?.stopReason, err, text: text.slice(0, 200), toolCalls: toolCalls.filter((t) => t.kind === "tool_call").map((t) => ({ title: t.title, k: t.k, meta: t.meta, raw: t.raw })),
    statuses: toolCalls.map((t) => `${t.title}:${t.status}`), perms, reports, mcpCalls: calls, stderr: c.stderr.slice(0, 300),
  };
}

if (import.meta.main) {
  const model = process.argv[2]!;
  const r = await runOnce(model);
  console.log(JSON.stringify(r, null, 1));
}
