// Run mock:web and dev:web in separate terminals, then open the Vite URL.
import {
  PROTOCOL_VERSION, type AgentStatus, type ClientMessage, type DaemonMessage, type IntakeItem, type IntakeState,
  type Metrics, type OpenQuestion, type PlanningStatus, type ProjectRepos, type QueueItem, type QueueState, type TranscriptEntry,
} from "../../src/daemon/protocol";
import { demandParts } from "../../src/metrics/metrics";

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
  approval("perm-1", "w1", "Bash", { command: "bun test src/import", description: "Run the import tests" }),
  approval("perm-2", "w1", "Write", { file_path: "src/import/rows.ts", content: Array.from({ length: 30 }, (_, i) => `export const row${i} = ${i};`).join("\n") }),
];
function approval(id: string, agent: string, tool: string, input: unknown): OpenQuestion {
  const shown = JSON.stringify(input, null, 2);
  return { id, from: agent, at: ago(1), text: `Allow ${agent} to run "${tool}"?\nInput: ${shown}`, options: ["yes", "no"], kind: "approval", agent, tool, input: shown };
}
let planning: PlanningStatus | null = { topic: "Import preview", file: "plans/2026-12-25-import-preview.md", since: ago(30) };
const entries: TranscriptEntry[] = [
  { ts: ago(5), type: "user", text: "Check the sample data." },
  { ts: ago(4), type: "tool_call", id: "1", name: "read", input: { file: "sample.csv" } },
  { ts: ago(4), type: "tool_result", id: "1", output: "id\n1\n2\n2" },
  { ts: ago(3), type: "assistant", model: model.name, text: "I found **one duplicate** in `sample.csv`." },
  { ts: ago(3), type: "turn_end", stopReason: "done" },
];

const projects: ProjectRepos[] = [
  { name: "demo", repos: ["demo/importer"] },
  { name: "work", repos: ["demo/dashboard"] },
];

function item(project: string, number: number, title: string, extra: Partial<IntakeItem> = {}): IntakeItem {
  const repo = projects.find(p => p.name === project)?.repos[0] ?? "demo/tools";
  const kind = extra.ci ? "pr" : "issue";
  return { kind, project, repo, number, title, url: `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`,
    author: "contributor", labels: [], assignees: [], assignedToMe: false, created: ago(number * 20), updated: ago(number), ...extra };
}
const assigned = { assignedToMe: true, assignees: [owner] };
const issue = item("demo", 36, "Handle empty columns", { labels: ["bug"] });
const pull = item("work", 57, "Show import history", { ci: "passing", review: "approved", mergeable: "yes" });
const intake: IntakeState = {
  fetched: ago(3),
  items: [
    item("demo", 42, "Preview the first ten rows", { ...assigned, labels: ["feature"], milestone: "v2" }),
    item("work", 12, "Paginate long reports", { ci: "pending", review: "review_required", mergeable: "unknown", needsMe: "review" }),
    item("demo", 47, "Support tab separators", { author: owner, ci: "passing", review: "none", mergeable: "yes", needsMe: "lgtm" }),
    item("", 14, "Document setup steps", { labels: ["docs"] }),
    item("work", 25, "Fix keyboard navigation", { ci: "failing", review: "changes_requested", mergeable: "no" }),
    issue, pull,
    item("", 98, "Update test fixtures", { draft: true, ci: "none", review: "none", mergeable: "unknown" }),
  ],
};

let sequence = 0;
const queue: QueueItem[] = [];
function add(project: string, title: string, state: QueueState, extra: Partial<QueueItem> = {}) {
  const id = "q" + ++sequence;
  const order = Math.max(-1, ...queue.filter(q => q.state === state).map(q => q.order)) + 1;
  queue.push({ id, project, title, state, order,
    source: { kind: "asked" }, addedBy: "orchestrator", added: ago(320), ...extra });
}
add("demo", "Validate file headers", "done", { done: ago(36) });
add("demo", "Check imported rows", "working", { task: "t1", agent: "w1", started: ago(14) });
add("demo", issue.title, "next", { source: { kind: "issue", repo: issue.repo, url: issue.url, number: issue.number } });
add("demo", "Benchmark large files", "queued", { source: { kind: "plan", file: "performance.md" } });
add("demo", "Add a sample file", "queued");
add("work", pull.title, "review", { started: ago(80), pr: { repo: pull.repo, url: pull.url, number: pull.number } });
add("work", "Save report filters", "next");
add("work", "Rebuild search index", "dropped", { done: ago(90) });

function metrics(): Metrics {
  const parts = demandParts({
    projects: projects.map(p => p.name), intake: intake.items, queue,
    questions: questions.map(q => ({ project: agents.find(a => a.id === q.from)?.project ?? "" })),
  });
  const result: Metrics = { updated: ago(), demand: [], projects: [] };
  for (const [project, counts] of parts) {
    const score = Object.values(counts).reduce((a, b) => a + b, 0);
    const history = project === "demo" ? [10, 9, 11, 8, 7, 9, 8, 8, 5, 6, 4, 5, 7]
      : project === "work" ? [0, 0, 1, 0, 2, 1, 1, 2, 3, 5, 3, 2, 2]
      : [2, 2, 1, 1, 0, 2, 1, 1, 3, 4, 2, 2, 1];
    if (project || score) result.demand.push({ project, parts: counts, score, history: [...history, score] });
    const items = intake.items.filter(i => i.project === project);
    result.projects.push({
      project, openIssues: items.filter(i => i.kind === "issue").length, openPrs: items.filter(i => i.kind === "pr").length,
      started14: project ? 12 : 1, done14: project ? 9 : 1, merged14: project ? 7 : 0,
      questionWaitMs14: project === "demo" ? 420000 : undefined,
    });
  }
  return result;
}

function move(message: Extract<ClientMessage, { type: "queue_move" }>) {
  const q = queue.find(q => q.id === message.id);
  if (!q) return "Unknown queue item";
  const state = message.state ?? q.state;
  if (message.state === "working") return "Start a task to move to working";
  const group = queue.filter(other => other !== q && other.state === state).sort((a, b) => a.order - b.order);
  const index = message.before ? group.findIndex(other => other.id === message.before) : group.length;
  if (index < 0) return "Expected another item in the same state";
  q.state = state;
  q.done = state === "done" || state === "dropped" ? ago() : undefined;
  group.splice(index, 0, q);
  group.forEach((other, i) => other.order = i);
}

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
      ws.subscribe("updates");
      ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, workspace, profile: workspace, pid: process.pid, owner } satisfies DaemonMessage));
    },
    async message(ws, data) {
      const m: ClientMessage = JSON.parse(String(data));
      const send = (message: DaemonMessage) => ws.send(JSON.stringify(message));
      const error = (message: string) => { send({ type: "error", re: m.type, message }); };
      const pushMetrics = () => server.publish("updates", JSON.stringify({ type: "metrics", metrics: metrics() } satisfies DaemonMessage));
      const update = (message: DaemonMessage) => {
        send({ type: "ok", re: m.type });
        server.publish("updates", JSON.stringify(message));
        if (message.type === "queue") pushMetrics();
      };
      switch (m.type) {
        case "status":
          send({ type: "status", agents, questions, projects, intake, queue, metrics: metrics(), ...(planning ? { planning } : {}),
            backends: [{ backend: "opencode", provider: "demo", ok: true, checkedAt: ago(4) }],
            cooldowns: [{ model: "Large", provider: "demo", until: ago(-10), reason: "rate_limit" }] });
          break;
        case "queue_add": {
          if (!m.title.trim() || m.title.length > 200 || /[\r\n]/.test(m.title)) return error("Invalid title");
          if (m.project && !projects.some(p => p.name === m.project)) return error("Unknown project");
          const existing = queue.find(q => q.source.url === m.source?.url && q.state !== "done" && q.state !== "dropped");
          if (m.source?.url && existing) return error("already in the queue as " + existing.id);
          add(m.project, m.title.trim(), m.state ?? "queued", { source: m.source ?? { kind: "asked" }, addedBy: "user", added: ago() });
          update({ type: "queue", items: queue });
          break;
        }
        case "queue_move": {
          const problem = move(m);
          if (problem) return error(problem);
          update({ type: "queue", items: queue });
          break;
        }
        case "intake_refresh":
          intake.fetched = ago();
          delete intake.error;
          update({ type: "intake", intake });
          break;
        case "plan_start": {
          if (planning) return error(`Planning mode is on already for: ${planning.topic}. End it first.`);
          const slug = m.topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "plan";
          planning = { topic: m.topic.trim(), file: m.file || `plans/2026-12-25-${slug}.md`, since: ago() };
          agents[0]!.model = { ...model, mode: "planning" };
          update({ type: "planning", planning });
          server.publish("updates", JSON.stringify({ type: "agents", agents }));
          break;
        }
        case "plan_done":
          if (!planning) return error("Planning mode is off.");
          // The mock says a plan whose topic has "draft" in it is not saved.
          if (!m.force && /draft/i.test(planning.topic)) {
            return error(`The plan file ${planning.file} is not saved yet. Ask the orchestrator to save the plan, or drop the plan.`);
          }
          planning = null;
          agents[0]!.model = model;
          update({ type: "planning", planning });
          server.publish("updates", JSON.stringify({ type: "agents", agents }));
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
          server.publish("updates", JSON.stringify({ type: "questions", questions }));
          pushMetrics();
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
