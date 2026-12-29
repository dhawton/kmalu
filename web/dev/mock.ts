// Run mock:web and dev:web in separate terminals, then open the Vite URL.
// A grouped page: "personal" serves it, "work" is grouped, "acme" is listed here but does not list personal.
// KMALU_MOCK_SINGLE=1: only "personal" (a page without a group).
import {
  PROTOCOL_VERSION, type AgentStatus, type ClientMessage, type DaemonMessage, type ForWorkspace, type GroupMember,
  type IntakeItem, type IntakeState, type Metrics, type OpenQuestion, type PlanningStatus, type ProjectRepos, type QueueItem, type QueueState,
  type TranscriptEntry,
} from "../../src/daemon/protocol";
import { demandParts } from "../../src/metrics/metrics";
import { usageRange } from "../../src/usage/log";
import { mockBurn, mockLimits, mockMachine } from "./mock-insights";
import { mockUsage } from "./mock-usage";
import { mockWorker, mockWorkerHistory, mockWorkers } from "./mock-workers";

const ago = (minutes = 0) => new Date(Date.now() - minutes * 60000).toISOString();
const machine = "laptop", owner = "demo";
const model = { key: "base", name: "Base" };
const entries: TranscriptEntry[] = [
  { ts: ago(5), type: "user", text: "Check the sample data." },
  { ts: ago(4), type: "tool_call", id: "1", name: "read", input: { file: "sample.csv" } },
  { ts: ago(4), type: "tool_result", id: "1", output: "id\n1\n2\n2" },
  { ts: ago(3), type: "assistant", model: model.name, text: "I found **one duplicate** in `sample.csv`." },
  { ts: ago(3), type: "turn_end", stopReason: "done" },
];

/** One mock workspace: its own agents, questions, projects, intake and queue. */
class Space {
  questions: OpenQuestion[] = [];
  planning: PlanningStatus | null = null;
  intake: IntakeState = { items: [] };
  queue: QueueItem[] = [];
  private sequence = 0;
  constructor(readonly name: string, readonly agents: AgentStatus[], readonly projects: ProjectRepos[], readonly history: number[][]) {}

  item(project: string, number: number, title: string, extra: Partial<IntakeItem> = {}): IntakeItem {
    const repo = this.projects.find(p => p.name === project)?.repos[0] ?? "demo/tools";
    const kind = extra.ci ? "pr" : "issue";
    return { kind, project, repo, number, title, url: `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`,
      author: "contributor", labels: [], assignees: [], assignedToMe: false, created: ago(number * 20), updated: ago(number), ...extra };
  }

  add(project: string, title: string, state: QueueState, extra: Partial<QueueItem> = {}) {
    const id = "q" + ++this.sequence;
    const order = Math.max(-1, ...this.queue.filter(q => q.state === state).map(q => q.order)) + 1;
    this.queue.push({ id, project, title, state, order,
      source: { kind: "asked" }, addedBy: "orchestrator", added: ago(320), ...extra });
  }

  metrics(): Metrics {
    const parts = demandParts({
      projects: this.projects.map(p => p.name), intake: this.intake.items, queue: this.queue,
      questions: this.questions.map(q => ({ project: this.agents.find(a => a.id === q.from)?.project ?? "" })),
    });
    const result: Metrics = { updated: ago(), demand: [], projects: [] };
    let i = 0;
    for (const [project, counts] of parts) {
      const score = Object.values(counts).reduce((a, b) => a + b, 0);
      const history = this.history[i++ % this.history.length]!;
      if (project || score) result.demand.push({ project, parts: counts, score, history: [...history, score] });
      const items = this.intake.items.filter(i => i.project === project);
      result.projects.push({
        project, openIssues: items.filter(i => i.kind === "issue").length, openPrs: items.filter(i => i.kind === "pr").length,
        started14: project ? 12 : 1, done14: project ? 9 : 1, merged14: project ? 7 : 0,
        questionWaitMs14: project === "demo" ? 420000 : undefined,
      });
    }
    return result;
  }

  move(message: Extract<ClientMessage, { type: "queue_move" }>) {
    const q = this.queue.find(q => q.id === message.id);
    if (!q) return "Unknown queue item";
    const state = message.state ?? q.state;
    if (message.state === "working") return "Start a task to move to working";
    const group = this.queue.filter(other => other !== q && other.state === state).sort((a, b) => a.order - b.order);
    const index = message.before ? group.findIndex(other => other.id === message.before) : group.length;
    if (index < 0) return "Expected another item in the same state";
    q.state = state;
    q.done = state === "done" || state === "dropped" ? ago() : undefined;
    group.splice(index, 0, q);
    group.forEach((other, i) => other.order = i);
  }
}

const personal = new Space("personal", [
  { id: "orch", role: "orchestrator", state: "working", model: { ...model, mode: "planning" }, pending: 0, lastActivity: ago(1) },
  { id: "w1", role: "worker", state: "working", model, project: "demo", task: "Check imported rows",
    branch: "import", worktree: "worktrees/import", pending: 0, lastActivity: ago() },
  { id: "w2", role: "worker", state: "failed", detail: "Test runner timed out", model, project: "demo",
    task: "Test the export", branch: "export", worktree: "worktrees/export", pending: 0, lastActivity: ago(8) },
], [
  { name: "demo", repos: ["demo/importer"] },
  { name: "reports", repos: ["demo/dashboard"] },
], [[10, 9, 11, 8, 7, 9, 8, 8, 5, 6, 4, 5, 7], [0, 0, 1, 0, 2, 1, 1, 2, 3, 5, 3, 2, 2], [2, 2, 1, 1, 0, 2, 1, 1, 3, 4, 2, 2, 1]]);
{
  const s = personal;
  s.questions = [
    { id: "q1", from: "orch", text: "How should the importer handle duplicate rows?", at: ago(2), options: ["Skip", "Overwrite"] },
    approval("perm-1", "w1", "Bash", { command: "bun test src/import", description: "Run the import tests" }),
    approval("perm-2", "w1", "Write", { file_path: "src/import/rows.ts", content: Array.from({ length: 30 }, (_, i) => `export const row${i} = ${i};`).join("\n") }),
  ];
  s.planning = { topic: "Import preview", file: "plans/2026-12-25-import-preview.md", since: ago(30) };
  const assigned = { assignedToMe: true, assignees: [owner] };
  const issue = s.item("demo", 36, "Handle empty columns", { labels: ["bug"] });
  const pull = s.item("reports", 57, "Show import history", { ci: "passing", review: "approved", mergeable: "yes" });
  s.intake = {
    fetched: ago(3),
    items: [
      s.item("demo", 42, "Preview the first ten rows", { ...assigned, labels: ["feature"], milestone: "v2" }),
      s.item("reports", 12, "Paginate long reports", { ci: "pending", review: "review_required", mergeable: "unknown", needsMe: "review" }),
      s.item("demo", 47, "Support tab separators", { author: owner, ci: "passing", review: "none", mergeable: "yes", needsMe: "lgtm" }),
      s.item("", 14, "Document setup steps", { labels: ["docs"] }),
      s.item("reports", 25, "Fix keyboard navigation", { ci: "failing", review: "changes_requested", mergeable: "no" }),
      issue, pull,
      s.item("", 98, "Update test fixtures", { draft: true, ci: "none", review: "none", mergeable: "unknown" }),
    ],
  };
  s.add("demo", "Validate file headers", "done", { done: ago(36) });
  s.add("demo", "Check imported rows", "working", { task: "t1", agent: "w1", started: ago(14) });
  s.add("demo", issue.title, "next", { source: { kind: "issue", repo: issue.repo, url: issue.url, number: issue.number } });
  s.add("demo", "Benchmark large files", "queued", { source: { kind: "plan", file: "performance.md" } });
  s.add("demo", "Add a sample file", "queued");
  s.add("reports", pull.title, "review", { started: ago(80), pr: { repo: pull.repo, url: pull.url, number: pull.number } });
  s.add("reports", "Save report filters", "next");
  s.add("reports", "Rebuild search index", "dropped", { done: ago(90) });
}

function approval(id: string, agent: string, tool: string, input: unknown): OpenQuestion {
  const shown = JSON.stringify(input, null, 2);
  return { id, from: agent, at: ago(1), text: `Allow ${agent} to run "${tool}"?\nInput: ${shown}`, options: ["yes", "no"], kind: "approval", agent, tool, input: shown };
}

const work = new Space("work", [
  { id: "orch", role: "orchestrator", state: "waiting_ask", detail: "ask_user", model, pending: 0, lastActivity: ago(6) },
  { id: "w1", role: "worker", state: "working", model, project: "acme", task: "Add the billing export",
    branch: "billing-export", worktree: "worktrees/billing-export", pending: 1, lastActivity: ago(2) },
], [
  { name: "acme", repos: ["acme/portal"] },
], [[3, 3, 4, 4, 5, 6, 6, 5, 7, 8, 8, 9, 9]]);
{
  const s = work;
  s.questions = [{ id: "q1", from: "orch", text: "Release the portal on Friday or wait for review?", at: ago(9), options: ["Friday", "Wait"] }];
  const pull = s.item("acme", 210, "Billing export as CSV", { ci: "failing", review: "review_required", mergeable: "yes", needsMe: "review" });
  s.intake = {
    fetched: ago(4),
    items: [s.item("acme", 205, "Invoices miss the tax line", { labels: ["bug"], assignedToMe: true, assignees: [owner] }), pull,
      s.item("acme", 199, "Slow search on large accounts", { labels: ["perf"] })],
  };
  s.add("acme", "Add the billing export", "working", { task: "t1", agent: "w1", started: ago(30) });
  s.add("acme", "Upgrade the date library", "queued");
}

const single = !!process.env.KMALU_MOCK_SINGLE;
const spaces = new Map((single ? [personal] : [personal, work]).map(s => [s.name, s]));
// Live agent links from Workers use the same ids and transcript as the run.
for (const s of spaces.values()) {
  for (const w of mockWorkers(s.name).open) {
    if (w.live) s.agents.push({ id: w.agent, role: w.role, task: w.title, project: w.project,
      branch: w.branch, worktree: w.worktree, ...w.live });
  }
}
const member = (name: string, extra: Partial<GroupMember> = {}): GroupMember =>
  ({ name, machine, local: true, dir: "/home/demo/" + name, state: "online", online: true, grouped: true, ...extra });
const workspaces = [member("personal", { own: true }), ...(single ? [] : [member("work"),
  member("acme", { state: "not_grouped", online: false, grouped: false, reason: "acme does not list /home/demo/personal in [web] group" })])];
const info = { workspace: "personal", profile: "personal", owner, machine, version: "kmalu dev", pid: process.pid, workspaces };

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
      for (const name of spaces.keys()) {
        // On the page, `workspace` is the label (it replaces the welcome's folder).
        ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, workspace: name, profile: name, pid: process.pid, owner, group: [] } satisfies DaemonMessage));
      }
    },
    async message(ws, data) {
      const m: ForWorkspace<ClientMessage> = JSON.parse(String(data));
      const name = m.workspace ?? "personal";
      const s = spaces.get(name);
      const send = (message: DaemonMessage) => ws.send(JSON.stringify({ ...message, workspace: name }));
      const publish = (message: DaemonMessage) => server.publish("updates", JSON.stringify({ ...message, workspace: name }));
      const error = (message: string) => { send({ type: "error", re: m.type, message }); };
      if (!s) return error(`unknown workspace ${name}`);
      const pushMetrics = () => publish({ type: "metrics", metrics: s.metrics() });
      const update = (message: DaemonMessage) => {
        send({ type: "ok", re: m.type });
        publish(message);
        if (message.type === "queue") pushMetrics();
      };
      switch (m.type) {
        case "status":
          send({ type: "status", agents: s.agents, questions: s.questions, projects: s.projects, intake: s.intake, queue: s.queue, metrics: s.metrics(), ...(s.planning ? { planning: s.planning } : {}),
            backends: [{ backend: "opencode", provider: "demo", ok: true, checkedAt: ago(4) }],
            cooldowns: s === personal ? [{ model: "Large", provider: "demo", until: ago(-10), reason: "rate_limit" }] : [] });
          break;
        case "queue_add": {
          if (!m.title.trim() || m.title.length > 200 || /[\r\n]/.test(m.title)) return error("Invalid title");
          if (m.project && !s.projects.some(p => p.name === m.project)) return error("Unknown project");
          const existing = s.queue.find(q => q.source.url === m.source?.url && q.state !== "done" && q.state !== "dropped");
          if (m.source?.url && existing) return error("already in the queue as " + existing.id);
          s.add(m.project, m.title.trim(), m.state ?? "queued", { source: m.source ?? { kind: "asked" }, addedBy: "user", added: ago() });
          update({ type: "queue", items: s.queue });
          break;
        }
        case "queue_move": {
          const problem = s.move(m);
          if (problem) return error(problem);
          update({ type: "queue", items: s.queue });
          break;
        }
        case "usage": {
          const r = usageRange(m);
          if ("error" in r) return error(r.error);
          send({ type: "usage", usage: mockUsage(r.range) });
          break;
        }
        case "limits":
          send({ type: "limits", limits: mockLimits() });
          break;
        case "burn":
          send({ type: "burn", burn: mockBurn(name) });
          break;
        case "machine":
          send({ type: "machine", machine: mockMachine() });
          break;
        case "workers":
          send({ type: "workers", workers: mockWorkers(name) });
          break;
        case "worker": {
          const worker = mockWorker(name, m.key);
          if (!worker) return error(`unknown worker ${m.key}`);
          send({ type: "worker", worker });
          break;
        }
        case "worker_history": {
          const page = mockWorkerHistory(name, m.key, m.before, m.limit);
          if (!page) return error(`unknown worker ${m.key}`);
          send({ type: "worker_history", key: m.key, ...page, ...(m.before !== undefined ? { before: m.before } : {}) });
          break;
        }
        case "intake_refresh":
          s.intake.fetched = ago();
          delete s.intake.error;
          update({ type: "intake", intake: s.intake });
          break;
        case "plan_start": {
          if (s.planning) return error(`Planning mode is on already for: ${s.planning.topic}. End it first.`);
          const slug = m.topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "plan";
          s.planning = { topic: m.topic.trim(), file: m.file || `plans/2026-12-25-${slug}.md`, since: ago() };
          s.agents[0]!.model = { ...model, mode: "planning" };
          update({ type: "planning", planning: s.planning });
          publish({ type: "agents", agents: s.agents });
          break;
        }
        case "plan_done":
          if (!s.planning) return error("Planning mode is off.");
          // The mock says a plan whose topic has "draft" in it is not saved.
          if (!m.force && /draft/i.test(s.planning.topic)) {
            return error(`The plan file ${s.planning.file} is not saved yet. Ask the orchestrator to save the plan, or drop the plan.`);
          }
          s.planning = null;
          s.agents[0]!.model = model;
          update({ type: "planning", planning: s.planning });
          publish({ type: "agents", agents: s.agents });
          break;
        case "subscribe": {
          ws.data.agent = name + "/" + m.agent;
          const run = mockWorkers(name).open.find(w => w.agent === m.agent);
          send({ type: "history", agent: m.agent, entries: run ? mockWorkerHistory(name, run.key)?.entries ?? [] : entries });
          break;
        }
        case "unsubscribe":
          ws.data.agent = "";
          break;
        case "user_reply":
          s.questions = s.questions.filter(q => q.id !== m.re);
          publish({ type: "questions", questions: s.questions });
          pushMetrics();
          send({ type: "notice", text: "Answered · " + m.text, at: ago() });
          break;
        case "input": {
          const agent = m.agent;
          send({ type: "event", agent, event: { type: "turn_start", source: "user", input: m.text } });
          for (const text of ["Message ", "**received**."]) {
            await Bun.sleep(200);
            if (ws.data.agent !== name + "/" + agent) return;
            send({ type: "event", agent, event: { type: "text", text } });
          }
          send({ type: "event", agent, event: { type: "turn_end", stopReason: "done" } });
          break;
        }
        case "interrupt":
          send({ type: "event", agent: m.agent, event: { type: "turn_end", stopReason: "interrupted" } });
          break;
        default:
          error("not allowed from the web page");
      }
    },
  },
});
console.log("Mock daemon at", server.url.href);
