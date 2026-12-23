// Tiny MCP stdio server for the spike. Tools: ping, report.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync } from "node:fs";
import { z } from "zod";

export function pingText(now = new Date()): string {
  return `pong ${now.toISOString()}`;
}

export function appendReport(file: string, type: "progress" | "done", text: string): string {
  const line = JSON.stringify({ time: new Date().toISOString(), type, text });
  appendFileSync(file, line + "\n");
  return line;
}

function logCall(name: string, args: unknown) {
  const f = process.env.KMALU_CALL_LOG;
  if (f) appendFileSync(f, JSON.stringify({ time: new Date().toISOString(), tool: name, args }) + "\n");
}

export function buildServer(reportFile: string): McpServer {
  const server = new McpServer({ name: "mcp-ping-oc", version: "0.0.1" });
  server.registerTool("ping", { description: "Returns pong and the current time." }, async () => {
    logCall("ping", {});
    return { content: [{ type: "text", text: pingText() }] };
  });
  server.registerTool(
    "report",
    {
      description: "Report progress or completion. type is 'progress' or 'done'.",
      inputSchema: { type: z.enum(["progress", "done"]), text: z.string() },
    },
    async ({ type, text }) => {
      logCall("report", { type, text });
      appendReport(reportFile, type, text);
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
  return server;
}

if (import.meta.main) {
  const file = process.env.KMALU_REPORT_FILE ?? "reports.jsonl";
  await buildServer(file).connect(new StdioServerTransport());
}
