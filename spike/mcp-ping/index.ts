import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync } from "node:fs";
import { z } from "zod";

const server = new McpServer({ name: "spike", version: "1.0.0" });
const reply = (text: string) => ({
  content: [{ type: "text" as const, text }],
});

server.registerTool("ping", { inputSchema: {} }, () =>
  reply("pong " + new Date().toISOString()),
);
server.registerTool(
  "report",
  {
    inputSchema: { type: z.enum(["progress", "done"]), text: z.string() },
  },
  (message) => {
    appendFileSync(
      Bun.argv[2] ?? "reports.jsonl",
      JSON.stringify(message) + "\n",
    );
    return reply("recorded");
  },
);

await server.connect(new StdioServerTransport());
