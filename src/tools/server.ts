// The MCP stdio server that offers one tool set per role (official SDK).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { builtinTools } from "./builtin";
import { scriptTool, scriptToolRoles } from "./script-tools";
import type { ToolContext, ToolDef, ToolOutput } from "./types";

/** The tools for `ctx.role`: built-in ones plus the script tools of that role. */
export function buildTools(ctx: ToolContext): ToolDef[] {
  const tools = builtinTools(ctx);
  const names = new Set(tools.map((t) => t.name));
  for (const spec of ctx.scriptTools ?? []) {
    if (!scriptToolRoles(spec).includes(ctx.role)) continue;
    if (names.has(spec.name)) throw new Error(`script tool ${spec.name} clashes with another tool`);
    names.add(spec.name);
    tools.push(scriptTool(spec, ctx));
  }
  return tools;
}

export function createToolServer(ctx: ToolContext): Server {
  const tools = new Map(buildTools(ctx).map((t) => [t.name, t]));
  const server = new Server({ name: "kmalu", version: "0.1.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as never })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const tool = tools.get(req.params.name);
    const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
    if (!tool) return fail(`unknown tool ${req.params.name}`);
    const v = tool.validate(req.params.arguments ?? {});
    if (!v.ok) return fail(`bad input for ${tool.name}: ${v.error}`);
    let out: ToolOutput;
    try {
      out = await tool.run(v.value, { signal: extra.signal });
    } catch (e) {
      return fail(`${tool.name} failed: ${(e as Error).message}`);
    }
    return { content: [{ type: "text" as const, text: out.text }], ...(out.isError ? { isError: true } : {}) };
  });
  return server;
}

/** Serve over stdin/stdout. The daemon passes a context that reaches its bus and host. */
export async function serveStdio(ctx: ToolContext): Promise<Server> {
  const server = createToolServer(ctx);
  await server.connect(new StdioServerTransport());
  return server;
}
