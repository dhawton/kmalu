// Run mock:web and dev:web in separate terminals, then open the Vite URL.
import { PROTOCOL_VERSION, type AgentStatus, type ClientMessage, type DaemonMessage, type OpenQuestion, type TranscriptEntry } from "../../src/daemon/protocol";

const ago = (minutes = 0) => new Date(Date.now() - minutes * 60000).toISOString();
const workspace = "personal", machine = "laptop", owner = "demo";
const info = { workspace, profile: workspace, owner, machine, version: "kmalu dev", pid: process.pid,
  workspaces: [{ name: workspace, machine, local: true }] };
const model = { key: "base", name: "Base" };
const agents: AgentStatus[] = [
  { id: "orch", role: "orchestrator", state: "working", model: { ...model, mode: "planning" }, pending: 0, lastActivity: ago(1) },
  { id: "w1", role: "worker", state: "working", model, project: "demo", task: "Check imported rows",
    branch: "import", worktree: "worktrees/import", pending: 0, lastActivity: ago() },
  { id: "w2", role: "worker", state: "failed", detail: "Test runner timed out", model, project: "demo",
    task: "Test the export", branch: "export", worktree: "worktrees/export", pending: 0, lastActivity: ago(8) },
];
let questions: OpenQuestion[] = [
  { id: "q1", from: "orch", text: "How should the importer handle duplicate rows?", at: ago(2), options: ["Skip", "Overwrite"] },
];
const entries: TranscriptEntry[] = [
  { ts: ago(5), type: "user", text: "Check the sample data." },
  { ts: ago(4), type: "tool_call", id: "1", name: "read", input: { file: "sample.csv" } },
  { ts: ago(4), type: "tool_result", id: "1", output: "id\n1\n2\n2" },
  { ts: ago(3), type: "assistant", model: model.name, text: "I found **one duplicate** in `sample.csv`." },
  { ts: ago(3), type: "turn_end", stopReason: "done" },
];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.KMALU_WEB_PORT ?? 3860),
  fetch(request, server) {
    const path = new URL(request.url).pathname;
    if (path === "/login") return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": "mock=1; HttpOnly; Path=/" } });
    if (path === "/api/info") return Response.json(info);
    if (path === "/ws" && server.upgrade(request, { data: { agent: "" } })) return;
    return new Response("Not found", { status: 404 });
  },
  websocket: {
    data: {} as { agent: string },
    open(ws) {
      ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, workspace, profile: workspace, pid: process.pid, owner } satisfies DaemonMessage));
    },
    async message(ws, data) {
      const m: ClientMessage = JSON.parse(String(data));
      const send = (message: DaemonMessage) => ws.send(JSON.stringify(message));
      switch (m.type) {
        case "status":
          send({ type: "status", agents, questions,
            backends: [{ backend: "opencode", provider: "demo", ok: true, checkedAt: ago(4) }],
            cooldowns: [{ model: "Large", provider: "demo", until: ago(-10), reason: "rate_limit" }] });
          break;
        case "subscribe":
          ws.data.agent = m.agent;
          send({ type: "history", agent: m.agent, entries });
          break;
        case "unsubscribe":
          ws.data.agent = "";
          break;
        case "user_reply":
          questions = questions.filter(q => q.id !== m.re);
          send({ type: "questions", questions });
          send({ type: "notice", text: "Answered · " + m.text, at: ago() });
          break;
        case "input": {
          const agent = m.agent;
          send({ type: "event", agent, event: { type: "turn_start", source: "user", input: m.text } });
          for (const text of ["Message ", "**received**."]) {
            await Bun.sleep(200);
            if (ws.data.agent !== agent) return;
            send({ type: "event", agent, event: { type: "text", text } });
          }
          send({ type: "event", agent, event: { type: "turn_end", stopReason: "done" } });
          break;
        }
        case "interrupt":
          send({ type: "event", agent: m.agent, event: { type: "turn_end", stopReason: "interrupted" } });
          break;
      }
    },
  },
});
console.log("Mock daemon at", server.url.href);
