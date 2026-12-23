// `kmalu tools`: the MCP server each backend spawns. It holds no state and no bus: it passes the tool list and each
// tool call to the daemon over the socket, with the agent's token. The daemon runs the tool as that
// agent only, so a model cannot act as another agent.
import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { PROTOCOL_VERSION, type DaemonMessage } from "./protocol";
import { connect, type Client } from "./server";

export const TOKEN_ENV = "KMALU_TOKEN";
export const SOCKET_ENV = "KMALU_SOCKET";
/** The token itself stays out of process arguments: the env names a private (0600) file that holds it. */
export const TOKEN_FILE_ENV = "KMALU_TOKEN_FILE";

/** The agent token from KMALU_TOKEN_FILE (or KMALU_TOKEN when set directly). */
export function readToken(env: Record<string, string | undefined>): string | undefined {
  const file = env[TOKEN_FILE_ENV];
  if (file) {
    try {
      return readFileSync(file, "utf8").trim() || undefined;
    } catch {
      return undefined;
    }
  }
  return env[TOKEN_ENV];
}

/** Connect to the daemon as the token's agent. Throws with the daemon's reason when it refuses. */
export async function toolClient(socketPath: string, token: string): Promise<Client> {
  const client = await connect(socketPath);
  client.send({ type: "hello", v: PROTOCOL_VERSION, client: "tools", token });
  const first = await client.wait((m) => m.type === "welcome" || m.type === "error");
  if (first.type === "error") {
    client.close();
    throw new Error(first.message);
  }
  return client;
}

let seq = 0;
const nextId = () => `c${++seq}`;

/** The relay as an MCP server on any transport (stdio in real use, in-memory in tests). */
export async function serveRelay(client: Client, transport: Transport): Promise<Server> {
  const server = new Server({ name: "kmalu", version: "0.1.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const id = nextId();
    client.send({ type: "tools_list", id });
    const r = await client.wait((m): m is Extract<DaemonMessage, { type: "tools" }> => m.type === "tools" && m.id === id);
    return { tools: r.tools.map((t) => ({ ...t, inputSchema: t.inputSchema as never })) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const id = nextId();
    const onAbort = () => client.send({ type: "tool_cancel", id });
    extra.signal.addEventListener("abort", onAbort, { once: true });
    try {
      client.send({ type: "tool_call", id, name: req.params.name, arguments: req.params.arguments ?? {} });
      // A blocking `ask` may wait for hours: no timeout here. The daemon owns the timeouts.
      const r = await client.wait(
        (m): m is Extract<DaemonMessage, { type: "tool_result" }> => m.type === "tool_result" && m.id === id,
        2 ** 31 - 1,
      );
      return { content: [{ type: "text" as const, text: r.text }], ...(r.isError ? { isError: true } : {}) };
    } catch (e) {
      return { content: [{ type: "text" as const, text: `kmalu daemon unreachable: ${(e as Error).message}` }], isError: true };
    } finally {
      extra.signal.removeEventListener("abort", onAbort);
    }
  });

  await server.connect(transport);
  return server;
}

/** Entry point of `kmalu tools`. Exits when the daemon goes away. */
export async function relayMain(env = process.env): Promise<number> {
  const socket = env[SOCKET_ENV];
  const token = readToken(env);
  if (!socket || !token) {
    console.error(`kmalu tools: set ${SOCKET_ENV} and provide a readable ${TOKEN_FILE_ENV} or set ${TOKEN_ENV}`);
    return 2;
  }
  let client: Client;
  try {
    client = await toolClient(socket, token);
  } catch (e) {
    console.error(`kmalu tools: ${(e as Error).message}`);
    return 1;
  }
  await serveRelay(client, new StdioServerTransport());
  await client.closed;
  return 0;
}
