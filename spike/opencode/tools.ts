// Ask the model which tools it has, under different configs. Usage: bun opencode/tools.ts <label> '<config json>'
import { AcpClient } from "./acp.ts";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const [label, cfg] = [process.argv[2]!, process.argv[3] ?? "{}"];
const dir = mkdtempSync(join(tmpdir(), "kmalu-oc-tools-"));
const callLog = join(dir, "calls.jsonl");
const c = new AcpClient(dir, ["acp"], { OPENCODE_CONFIG_CONTENT: cfg });
let text = "", perms: string[] = [];
c.onNotify = (m, p) => { const u = p.update; if (u?.sessionUpdate === "agent_message_chunk") text += u.content.text; };
c.onRequest = (m, p) => { perms.push(p.toolCall?.title + ":" + p.toolCall?.kind); return { outcome: { outcome: "selected", optionId: p.options.find((o: any) => o.kind === "allow_once")?.optionId ?? p.options[0].optionId } }; };
await c.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "spike", version: "0" } });
const s = await c.call("session/new", { cwd: dir, mcpServers: [{ name: "kmalu", command: "bun", args: [resolve(import.meta.dir, "../mcp-ping-oc/server.ts")], env: [{ name: "KMALU_CALL_LOG", value: callLog }, { name: "KMALU_REPORT_FILE", value: join(dir, "r.jsonl") }] }] });
await c.call("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "opencode-go/deepseek-v4.1-flash" });
await c.call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "List the exact names of every tool you can call, comma separated, nothing else." }] });
console.log(label, JSON.stringify({ tools: text.slice(0, 600), perms }));
c.kill();
