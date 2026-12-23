import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("ping and report work over stdio", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "oc-")), "r.jsonl");
  const transport = new StdioClientTransport({
    command: "bun",
    args: [join(import.meta.dir, "server.ts")],
    env: { ...(process.env as Record<string, string>), KMALU_REPORT_FILE: file },
  });
  const client = new Client({ name: "t", version: "0" });
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  expect(tools).toEqual(["ping", "report"]);
  const ping: any = await client.callTool({ name: "ping", arguments: {} });
  expect(ping.content[0].text).toMatch(/^pong \d{4}-/);
  await client.callTool({ name: "report", arguments: { type: "done", text: "hi" } });
  const rows = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ type: "done", text: "hi" });
  const bad: any = await client.callTool({ name: "report", arguments: { type: "nope", text: "x" } });
  expect(bad.isError).toBe(true);
  await client.close();
});
