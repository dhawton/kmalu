import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { unlinkSync } from "node:fs";

test("stdio ping, append reports and reject malformed input", async () => {
  const path = import.meta.dir + "/" + crypto.randomUUID() + ".jsonl";
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [import.meta.dir + "/index.ts", path],
      }),
    );
    expect((await client.callTool({ name: "ping" })).content).toEqual([
      { type: "text", text: expect.stringMatching(/^pong \d{4}-/) },
    ]);
    const messages = ["progress", "done"].map((type) => ({
      type,
      text: "ok\n!",
    }));
    for (const message of messages)
      expect(
        (await client.callTool({ name: "report", arguments: message })).isError,
      ).toBeFalsy();
    expect(
      (
        await client.callTool({
          name: "report",
          arguments: { type: "bad", text: "" },
        })
      ).isError,
    ).toBe(true);
    expect(
      (await Bun.file(path).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(messages);
  } finally {
    await client.close();
    if (await Bun.file(path).exists()) unlinkSync(path);
  }
});
