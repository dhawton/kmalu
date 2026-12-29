// Mock worker history for the web page: invented runs over 30 days, reported by the daemon's own code.
import type { TranscriptEntry, WorkerDetail, WorkersReport } from "../../src/daemon/protocol";
import type { UsageLine } from "../../src/usage/log";
import { runKey, titleOf, type WorkerRun } from "../../src/workers/log";
import { doing, historyPage, listRuns, runEntries, workerDetail, workersReport, type Live, type RunView } from "../../src/workers/report";
import { taskList } from "../../src/workers/tasks";
import { line, MODELS, random } from "./mock-usage";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const PROJECTS = ["alpha", "beta", "gamma"];
const TASKS = [
  "Add a CSV export to the report page", "Fix the time zone in the calendar", "Speed up the search index",
  "Write the setup guide", "Move the settings form to the new layout", "Retry a failed upload", "Show the import history",
  "Remove the old date library", "Check empty columns in the importer", "Add keyboard navigation to the table",
  "Cache the project list", "Explain the error when a file is too big", "Sort the invoice list by due date",
  "Test the export with large files", "Split the parser into two modules", "Make the sidebar work on small screens",
];
const WORK = ["build", "hard", "ui", "quick", "docs", "scan"];
const BRANCH = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24).replace(/-$/, "");

interface MockData { runs: WorkerRun[]; lines: UsageLine[]; live: Map<string, Live>; now: number }

/** Task lists: agent id -> the tool and how many of its items are done. "alpha-search" keeps none. */
const LISTS: Record<string, ["TodoWrite" | "TaskCreate" | "update_plan", number]> = {
  "alpha-export": ["TodoWrite", 2], "beta-calendar": ["update_plan", 3], "gamma-guide": ["TaskCreate", 5], "alpha-again": ["TodoWrite", 5],
};
const STEPS = ["Read the code and the open issue", "Write a failing test", "Make the change", "Update the docs", "Run all checks and open the PR"];

/** A run whose chat log is gone. */
const NO_LOG = /^old-2@/;

function make(space: string, now: number): MockData {
  const main = space === "personal";
  const rnd = random(main ? 11 : 23);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const runs: WorkerRun[] = [];
  const lines: UsageLine[] = [];
  const live = new Map<string, Live>();
  let n = 0;

  /** 20 to 120 turns between two times. The context grows, so cache reads climb until the run starts over. */
  const turns = (agent: string, role: "worker" | "reviewer", work: string, project: string, from: number, to: number) => {
    const count = 20 + Math.floor(rnd() * 101);
    const models = [pick(MODELS), pick(MODELS)];
    // Some runs move to a second model on the way.
    const change = rnd() < 0.4 ? Math.floor(count * (0.4 + rnd() * 0.4)) : count;
    let context = 15_000;
    for (let i = 0; i < count; i++) {
      const m = models[i < change ? 0 : 1]!;
      context = context > 380_000 || i === change ? 30_000 : context + Math.floor(rnd() * 12_000);
      const output = Math.floor(300 + rnd() * rnd() * 14_000);
      // Turns are not evenly spread: a run waits at times.
      const at = Math.floor(from + (to - from) * ((i + 1 - rnd() * 0.8) / count));
      const step = (to - from) / count;
      lines.push(line({ at, agent, role, work: i % 40 === 39 ? "summary" : work, project, m, input: Math.floor(200 + rnd() * 9000), output,
        cacheRead: context, cacheWrite: m.backend === "claude" ? Math.floor(rnd() * 14_000) : 0,
        reasoning: m.backend === "codex" ? Math.floor(output * rnd() * 0.6) : 0, ms: Math.floor(step * (0.2 + rnd() * 0.6)) }));
    }
    return models[change < count ? 1 : 0]!;
  };

  const worker = (agent: string, title: string, started: number, extra: Partial<WorkerRun> = {}): WorkerRun => {
    const project = extra.project ?? pick(PROJECTS);
    const at = new Date(started).toISOString();
    const branch = `kmalu/${agent}`;
    const brief = `${title}\n\nWhy: users asked for it more than once.\n\n- Keep the change small and use the parts that exist.\n- Add tests for the edge cases.\n- Update the docs when the behavior changes.\n\nReport when the checks pass.`;
    const run: WorkerRun = { key: runKey(agent, at), agent, role: "worker", project, title: titleOf(brief), brief, branch, base: "origin/main",
      worktree: `/home/demo/${project}/.worktrees/${agent}`, work: pick(WORK), started: at, ...extra };
    if (run.readOnly) run.work = "scan";
    runs.push(run);
    return run;
  };
  const reviewer = (of: WorkerRun, started: number, closed: number | undefined, outcome?: WorkerRun["outcome"]) => {
    const agent = `rv-${of.agent}-${(++n * 7919 % 65536).toString(16).padStart(4, "0")}-sonnet`;
    const at = new Date(started).toISOString();
    const run: WorkerRun = { key: runKey(agent, at), agent, role: "reviewer", project: of.project, title: `Review of ${of.agent}`,
      brief: `[kmalu review]\nTask ${of.agent} in project ${of.project}.\n\n## Task brief\n${of.title}`, branch: of.branch, base: of.base, worktree: of.worktree,
      readOnly: true, work: "review", reviewOf: of.agent, started: at, ...(closed ? { closed: new Date(closed).toISOString(), outcome: outcome ?? "done" } : {}) };
    runs.push(run);
    turns(agent, "reviewer", "review", of.project, started, closed ?? now);
    return run;
  };

  // Open runs, each in another state.
  const open: [string, string, number, Live["state"], number, string | undefined][] = main ? [
    ["alpha-export", TASKS[0]!, 3.2 * HOUR, "working", 0.3, undefined],
    ["beta-calendar", TASKS[1]!, 6.5 * HOUR, "waiting_ask", 14, "question: Which time zone do we store?"],
    ["gamma-guide", TASKS[3]!, 26 * HOUR, "idle", 95, undefined],
    ["alpha-search", TASKS[2]!, 9 * HOUR, "failed", 41, "no model left"],
  ] : [["alpha-billing", "Add the billing export", 2 * HOUR, "working", 1, undefined]];
  for (const [agent, title, age, state, quiet, detail] of open) {
    const run = worker(agent, title, now - age, { project: agent.split("-")[0]!, ...(state === "working" ? { queue: "q-12" } : {}),
      ...(state === "idle" ? { pr: { repo: "demo/gamma", number: 88, url: "https://github.com/demo/gamma/pull/88" } } : {}) });
    const m = turns(agent, "worker", run.work!, run.project, now - age + 2 * MINUTE, now - quiet * MINUTE);
    live.set(run.key, { state, ...(detail ? { detail } : {}), model: { key: m.model, name: m.model.split("/").at(-1)!, effort: "high" },
      lastActivity: new Date(now - quiet * MINUTE).toISOString(), pending: state === "waiting_ask" ? 1 : 0 });
  }

  // Closed runs: 17 workers and 5 reviewers over 30 days, newest first.
  const count = main ? 17 : 5;
  for (let i = 0; i < count; i++) {
    const closed = now - (0.15 + (i * 29) / count) * DAY - rnd() * 4 * HOUR;
    const length = (0.6 + rnd() * 7) * HOUR;
    const project = PROJECTS[i % 3]!;
    const title = TASKS[(i + 4) % TASKS.length]!;
    const outcome = i % 7 === 5 ? "failed" : i % 5 === 3 ? "closed" : "done";
    const number = 40 + count - i;
    // The first two closed runs have one agent id: an id can come back.
    const agent = i < 2 && main ? "alpha-again" : `${project}-${BRANCH(title).split("-").slice(0, 2).join("-")}-${i}`;
    const run = worker(agent, title, closed - length, { project: i < 2 && main ? "alpha" : project, closed: new Date(closed).toISOString(), outcome,
      ...(i % 6 === 4 ? { readOnly: true } : outcome === "done" ? { pr: { repo: `demo/${project}`, number, url: `https://github.com/demo/${project}/pull/${number}` } } : {}),
      ...(i % 3 === 0 ? { queue: `q-${i + 1}` } : {}), ...(i % 8 === 6 ? { child: "tools" } : {}) });
    turns(agent, "worker", run.work!, run.project, closed - length + MINUTE, closed - MINUTE);
    if (i % 4 === 1) reviewer(run, closed - length * 0.2, closed - length * 0.05, i === 9 ? "failed" : "done");
  }
  // Runs from before kmalu kept records: usage lines only.
  if (main) for (let i = 1; i <= 4; i++) {
    const end = now - (19 + i * 2.3) * DAY;
    turns(`old-${i}`, i === 4 ? "reviewer" : "worker", i === 4 ? "review" : pick(WORK), PROJECTS[i % 3]!, end - (1 + rnd() * 5) * HOUR, end);
  }
  return { runs, lines, live, now };
}

const cache = new Map<string, { data: MockData; views: RunView[] }>();
function load(space: string) {
  let c = cache.get(space);
  if (!c) {
    const data = make(space, Date.now());
    cache.set(space, c = { data, views: listRuns(data.runs, data.lines, data.now) });
  }
  return c;
}

/** About 60 entries of every type between the run's first and last turn. */
function chat(v: RunView): TranscriptEntry[] {
  if (NO_LOG.test(v.run.key)) return [];
  const start = Date.parse(v.run.started), end = Date.parse(v.to ?? v.turns.at(-1)?.t ?? v.run.started);
  const out: TranscriptEntry[] = [];
  const COUNT = 60;
  const model = v.turns[0]?.model;
  const add = (e: TranscriptEntry extends infer T ? T extends unknown ? Omit<T, "ts"> : never : never) =>
    out.push({ ts: new Date(start + Math.floor(((end - start) * out.length) / COUNT)).toISOString(), ...e } as TranscriptEntry);
  add({ type: "user", text: v.run.brief ?? "[kmalu task]\nCheck the sample data and report." });
  // The list grows done by done, in the shape of each tool.
  const [tool, done] = LISTS[v.run.agent] ?? [];
  const list = (n: number) => {
    const status = (i: number, doing: string) => (i < n ? "completed" : i === n ? doing : "pending");
    if (tool === "TodoWrite") add({ type: "tool_call", id: `list${n}`, name: tool, input: { todos: STEPS.map((s, i) => ({ content: s, status: status(i, "in_progress"), activeForm: s })) } });
    if (tool === "update_plan") add({ type: "tool_call", id: `list${n}`, name: tool, input: { plan: STEPS.map((s, i) => ({ step: s, status: status(i, "inProgress") })) } });
    if (tool === "TaskCreate") STEPS.forEach((s, i) => {
      if (!n) {
        add({ type: "tool_call", id: `new${i}`, name: tool, input: { subject: s, description: s } });
        add({ type: "tool_result", id: `new${i}`, output: `Task #${i + 1} created successfully: ${s}` });
      } else if (i < n) add({ type: "tool_call", id: `up${n}-${i}`, name: "TaskUpdate", input: { taskId: String(i + 1), status: "completed" } });
    });
  };
  if (tool) for (const n of [0, done!]) list(n);
  const files = ["src/report/export.ts", "src/report/table.ts", "docs/export.md", "src/import/rows.ts"];
  for (let i = 0; out.length < COUNT - 3; i++) {
    const file = files[i % files.length]!;
    if (i === 8) add({ type: "model_switch", from: "opus", to: "sonnet", reason: "quota", text: "kmalu: Opus is out of quota, now Sonnet" });
    add({ type: "assistant", model, text: ["I read the code first. The export has **one** entry point.", "The test fails on empty rows, so I handle them:\n\n```ts\nif (!rows.length) return header;\n```",
      "Now I run the checks.", "- The parser is done\n- The docs are next"][i % 4]! });
    add({ type: "tool_call", id: `t${i}`, name: ["Read", "Edit", "Bash", "Grep"][i % 4]!,
      input: [{ file_path: file }, { file_path: file, old_string: "return rows;", new_string: "return rows.filter(Boolean);" }, { command: "bun test src/report", description: "Run the report tests" }, { pattern: "exportRows", path: "src" }][i % 4] });
    add(i % 9 === 6 ? { type: "tool_result", id: `t${i}`, output: "1 test failed: expected 3 rows, received 2", isError: true }
      : { type: "tool_result", id: `t${i}`, output: ["export function exportRows(rows: Row[]) {\n  return rows;\n}", "ok", "12 pass\n0 fail", `${file}:14: exportRows(rows)`][i % 4]! });
    if (i % 5 === 4) {
      add({ type: "turn_end", stopReason: i === 9 ? "interrupted" : "done" });
      add({ type: "user", text: "[answer from orch] Yes, go on with that." });
    }
  }
  const steps = [["Bash", { command: "bun test src && bunx tsc --noEmit", description: "Run all checks" }], ["Edit", { file_path: "src/report/export.ts", old_string: "rows", new_string: "rows.filter(Boolean)" }],
    ["ask", { kind: "question", text: "Which time zone do we store?" }], ["report", { kind: "done", text: "The guide is ready. The PR is open." }]] as const;
  const [name, input] = steps[{ working: 1, waiting_ask: 2, idle: 3 }[liveState(v)?.state as string] ?? 0]!;
  add({ type: "tool_call", id: "last", name, input });
  const failed = v.run.outcome === "failed" || (!v.run.closed && liveState(v)?.state === "failed");
  if (v.run.closed || failed) {
    add({ type: "tool_result", id: "last", output: failed ? "timed out" : "48 pass\n0 fail", ...(failed ? { isError: true } : {}) });
    add(failed ? { type: "turn_end", stopReason: "error", error: "quota: no model left" } : { type: "turn_end", stopReason: "done" });
  }
  return runEntries(out, v);
}

/** The mock live state of an open run, in any workspace. */
const liveState = (v: RunView) => [...cache.values()].map((c) => c.data.live.get(v.run.key)).find(Boolean);

function liveOf(space: string, run: WorkerRun): Live | undefined {
  const { data, views } = load(space);
  const live = data.live.get(run.key);
  if (!live) return undefined;
  const entries = chat(views.find((v) => v.run.key === run.key)!);
  const last = doing(entries), tasks = taskList(entries);
  return { ...live, ...(last ? { doing: last } : {}), ...(tasks ? { tasks } : {}) };
}

/** The runs and their usage lines, for the burn rows. */
export function mockRuns(space: string) {
  const { data, views } = load(space);
  return { views, lines: data.lines };
}

export function mockWorkers(space: string): WorkersReport {
  return workersReport(load(space).views, (run) => liveOf(space, run));
}

export function mockWorker(space: string, key: string): WorkerDetail | undefined {
  const v = load(space).views.find((x) => x.run.key === key);
  return v && workerDetail(v, chat(v), v.run.closed ? undefined : liveOf(space, v.run));
}

export function mockWorkerHistory(space: string, key: string, before?: string, limit?: number) {
  const v = load(space).views.find((x) => x.run.key === key);
  return v && historyPage(chat(v), before, limit);
}
