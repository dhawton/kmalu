// Lifecycle tests: interrupt, input between turns, steering mid-turn, resume.
import { AcpClient } from "./acp.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const MODEL = process.argv[2] ?? "opencode-go/deepseek-v4.1-flash";
const dir = mkdtempSync(join(tmpdir(), "kmalu-oc-life-"));
function mk() {
  const c = new AcpClient(dir);
  const ev: { t: number; kind: string; text?: string }[] = [];
  const t0 = performance.now();
  c.onNotify = (m, p) => {
    if (m !== "session/update") return;
    const u = p.update;
    ev.push({ t: Math.round(performance.now() - t0), kind: u.sessionUpdate, text: u.content?.text?.slice(0, 40) });
  };
  c.onRequest = () => { throw new Error("no"); };
  return { c, ev };
}
const log = (k: string, v: any) => console.log(k, JSON.stringify(v));
const a = mk();
await a.c.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "spike", version: "0" } });
const s = await a.c.call("session/new", { cwd: dir, mcpServers: [] });
const sid = s.sessionId;
await a.c.call("session/set_config_option", { sessionId: sid, configId: "model", value: MODEL });

// 1. interrupt
const long = a.c.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "Count from 1 to 300, one number per line, no other text." }] });
await Bun.sleep(3000);
const tCancel = performance.now();
a.c.notify("session/cancel", { sessionId: sid });
const r1: any = await long.catch((e) => ({ err: e.rpc }));
log("interrupt", { stop: r1.stopReason ?? r1.err, msToStop: Math.round(performance.now() - tCancel), chunksBefore: a.ev.length });

// 2. input between turns (context kept)
const r2: any = await a.c.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "Reply with only the word: blue" }] });
log("turn2", { stop: r2.stopReason });

// 3. steering: second prompt while first runs
a.ev.length = 0;
const p3 = a.c.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "Count from 1 to 200, one number per line, no other text." }] });
await Bun.sleep(2500);
const t4 = performance.now();
const p4 = a.c.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "New instruction: stop counting and reply with only the word: green" }] });
const [r3, r4]: any[] = await Promise.all([p3.catch((e) => ({ err: e.rpc })), p4.catch((e) => ({ err: e.rpc }))]);
log("steer", { first: r3.stopReason ?? r3.err, second: r4.stopReason ?? r4.err, msSecondDone: Math.round(performance.now() - t4), tail: a.ev.slice(-3) });
a.c.kill();

// 4. resume after restart
const b = mk();
await b.c.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "spike", version: "0" } });
const l = await b.c.call("session/load", { sessionId: sid, cwd: dir, mcpServers: [] }).catch((e) => ({ err: e.rpc }));
log("load", { ok: !l.err, err: l.err, replayed: b.ev.length, modelAfter: l.configOptions?.find((o: any) => o.id === "model")?.currentValue });
b.ev.length = 0;
let text = "";
b.c.onNotify = (m, p) => { if (p.update?.sessionUpdate === "agent_message_chunk") text += p.update.content.text; };
const r5: any = await b.c.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "What single word did I ask you to reply with two turns ago? Answer with that word only." }] });
log("resume-prompt", { stop: r5.stopReason, text: text.slice(0, 100) });
b.c.kill();
