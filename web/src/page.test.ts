import { expect, test } from "bun:test";
import { compileScript, parse } from "vue/compiler-sfc";
import { renderToString } from "vue/server-renderer";
import Markdown from "./Markdown";
import { current, follow, receive, space, store } from "./store";

test("Markdown formats model text without interpreting HTML or executable links", async () => {
  const html = await renderToString(Markdown({
    text: "**bold** <img src=x> [bad](javascript:alert()) [ok](https://example.com)\n```\n<script>\n```",
  }));
  expect(html).toContain("<strong>bold</strong>");
  expect(html).toContain("&lt;img src=x&gt;");
  expect(html).toContain("<code>&lt;script&gt;</code>");
  expect(html).not.toContain('href="javascript:');
  expect(html).toContain('href="https://example.com"');
});

test("PR references in model text and notices are safe links; agent HTML stays text", async () => {
  const { default: Linked } = await import("./Linked");
  const { h } = await import("vue");
  const html = await renderToString(Markdown({
    text: "Fixed #12 in owner/repo#3 <script>alert(1)</script>, not `owner/repo#4`. **https://github.com/owner/repo/pull/5**",
    repo: "owner/app",
  }));
  expect(html).toContain('<a class="link" href="https://github.com/owner/app/pull/12" target="_blank" rel="noopener noreferrer" title="https://github.com/owner/app/pull/12">#12</a>');
  expect(html).toContain('href="https://github.com/owner/repo/pull/3" target="_blank" rel="noopener noreferrer"');
  expect(html).toContain("<strong><a class=\"link\" href=\"https://github.com/owner/repo/pull/5\"");
  expect(html).toContain(">owner/repo#5</a></strong>");
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<script>");
  expect(html).toContain("<code>owner/repo#4</code>");

  // A notice has no agent: a bare #12 stays text. A tricky reference cannot break out of the attribute.
  const notice = await renderToString(h("div", [h(Linked, { text: 'kmalu: #12 merged owner/repo#7 "><img src=x onerror=alert(1)>' })]));
  expect(notice).toContain("kmalu: #12 merged ");
  expect(notice).not.toContain("pull/12");
  expect(notice).toContain('href="https://github.com/owner/repo/pull/7"');
  expect(notice).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
  expect(notice).not.toContain("<img");
});

test("history replaces old turns, streamed chunks join and late events stay with their agent", () => {
  const agent = "orch";
  follow(agent);
  receive({ type: "agents", agents: [{ id: agent, role: "orchestrator", state: "working", pending: 0 }] });
  receive({ type: "history", agent, entries: [{ type: "user", text: "hello", ts: "t" }] });
  receive({ type: "event", agent, event: { type: "model", model: { key: "base", name: "Base", mode: "planning" } } });
  for (const text of ["ab", "cd"]) receive({ type: "event", agent, event: { type: "text", text } });
  receive({ type: "event", agent, event: { type: "turn_end", stopReason: "done" } });
  receive({ type: "event", agent, event: { type: "state", state: "idle" } });
  expect(current.value?.state).toBe("idle");
  expect(store.lines).toHaveLength(3);
  expect(store.lines[1]).toMatchObject({ type: "assistant", text: "abcd", model: "Base · planning" });
  receive({ type: "history", agent, entries: [{ type: "user", text: "new", ts: "t" }] });
  expect(store.lines).toHaveLength(1);
  follow("w1");
  receive({ type: "event", agent, event: { type: "text", text: "late" } });
  receive({ type: "history", agent, entries: [{ type: "assistant", text: "old", ts: "t" }] });
  expect(store.lines).toHaveLength(0);
});

/** Bun loads a .vue file as its path. Compile single-file components here, the way Vite does for the page. */
function vuePlugin() {
  Bun.plugin({
    name: "vue-sfc",
    setup(build) {
      build.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
        const { descriptor } = parse(await Bun.file(path).text(), { filename: path });
        const script = compileScript(descriptor, { id: path, inlineTemplate: true });
        return { contents: script.content, loader: "ts" };
      });
    },
  });
}

async function renderOverview() {
  const { createSSRApp, h } = await import("vue");
  const { default: Overview } = await import("./Overview.vue");
  // The flow board reads the screen width at setup.
  const g = globalThis as { window?: unknown };
  g.window = { matchMedia: () => ({ matches: false }) };
  try {
    return await renderToString(createSSRApp({ render: () => h(Overview) }));
  } finally {
    delete g.window;
  }
}

test("Needs me shows approvals apart and first, with Allow and Deny; questions stay questions; the title counts both", async () => {
  vuePlugin();
  const { approvals, asks, pageTitle } = await import("./store");
  store.info = { workspace: "demo", profile: "demo", machine: "laptop", version: "dev", workspaces: [] };
  receive({ type: "status", agents: [{ id: "orch", role: "orchestrator", state: "working", pending: 0 }], questions: [], planning: { topic: "Login flow", file: "plans/login.md", since: "2026-01-01T00:00:00Z" } });
  receive({ type: "questions", questions: [
    { id: "q1", from: "orch", at: "2026-01-01T00:00:00Z", text: "Skip or overwrite?", options: ["Skip", "Overwrite"] },
    { id: "perm-1", from: "w1", at: "2026-01-01T00:00:00Z", text: 'Allow w1 to run "Bash"?', options: ["yes", "no"],
      kind: "approval", agent: "w1", tool: "Bash", input: '{\n  "command": "rm -rf build"\n}' },
    { id: "perm-2", from: "w1", at: "2026-01-01T00:00:00Z", text: 'Allow w1 to run "Write"?', options: ["yes", "no"],
      kind: "approval", agent: "w1", tool: "Write", input: "x\n".repeat(40) },
  ] });
  expect(approvals.value.map(q => q.id)).toEqual(["perm-1", "perm-2"]);
  expect(asks.value.map(q => q.id)).toEqual(["q1"]);
  expect(pageTitle("kmalu · Overview", space().questions.length)).toBe("(3) kmalu · Overview");
  expect(pageTitle("kmalu · Overview", 0)).toBe("kmalu · Overview");

  const html = await renderOverview();
  const needs = html.slice(html.indexOf("Needs me"));
  expect(needs.indexOf("Approval")).toBeLessThan(needs.indexOf("Skip or overwrite?"));
  expect(needs).toContain("Bash");
  expect(needs).toContain("rm -rf build");
  expect(needs.match(/>(?:<svg[^]*?<\/svg>)?Allow</g)).toHaveLength(2);
  expect(needs.match(/>(?:<svg[^]*?<\/svg>)?Deny</g)).toHaveLength(2);
  // Long input is folded.
  expect(needs).toContain("<details");
  expect(needs).toContain("Input · 41 lines");
  // The question keeps its options, without Allow / Deny.
  expect(needs).toContain("Overwrite");
  // The workspace card shows the planning badge.
  expect(html).toContain("Planning: Login flow");
  expect(html).toContain("plans/login.md");
  store.info = null;
});

test("planning follows status and pushes; a refused plan_done shows its reason and offers Drop plan", async () => {
  vuePlugin();
  const { createSSRApp, h } = await import("vue");
  const { default: Planning } = await import("./Planning.vue");
  const render = () => renderToString(createSSRApp({ render: () => h(Planning, { workspace: "" }) }));
  receive({ type: "status", agents: [], questions: [] });
  expect(space().planning).toBeNull();
  expect(await render()).toContain(">Plan</button>");
  const planning = { topic: "Search", file: "plans/search.md", since: "2026-01-01T00:00:00Z" };
  receive({ type: "planning", planning });
  expect(space().planning).toEqual(planning);
  // An error also shows as a toast, on a timer.
  const g = globalThis as { window?: unknown };
  g.window = { clearTimeout: () => {}, setTimeout: () => 0 };
  try {
    receive({ type: "error", re: "plan_done", message: "The plan file plans/search.md is not saved yet. Ask the orchestrator to save the plan, or drop the plan." });
  } finally {
    delete g.window;
  }
  expect(space().planError).toContain("not saved");
  const html = await render();
  expect(html).toContain("Planning: Search");
  expect(html).toContain("Start the work");
  expect(html).toContain("is not saved yet");
  expect(html.match(/Drop plan/g)).toHaveLength(2);
  receive({ type: "planning", planning: null });
  expect(space().planError).toBe("");
  expect(await render()).not.toContain("Planning:");
});

test("Usage shows the requested range, loading, empty and unpriced turns", async () => {
  vuePlugin();
  const { createSSRApp, h } = await import("vue");
  const { default: Usage } = await import("./Usage.vue");
  const { mockUsage } = await import("../dev/mock-usage");
  const render = () => renderToString(createSSRApp({ render: () => h(Usage) }));
  const workspace = "usage-test";
  store.info = { workspace, profile: "test", machine: "laptop", version: "dev", workspaces: [] };
  store.live = true;
  try {
    receive({ type: "status", agents: [], questions: [] });
    expect(await render()).toContain("Loading usage");
    const now = new Date(2026, 11, 29, 12).getTime();
    const usage = mockUsage(7, now);
    receive({ type: "usage", usage: { ...usage, rows: [], agents: [] } });
    expect(await render()).toContain("No usage recorded");
    receive({ type: "usage", usage });
    receive({ type: "usage", usage: mockUsage(14, now) });
    const html = await render();
    expect(html).toContain('aria-pressed="true">7 days');
    expect(html).toContain("vs. previous 7 days");
    for (const section of ["By model", "By project", "Top workers"]) {
      expect(html).toContain('aria-label="' + section + ' · Tokens in + out by day"');
      expect(html).toContain('aria-label="' + section + ' · Estimated cost by day"');
    }
    expect(html).toContain("CLI reported · at API prices");
    expect(html).toContain("From rates");
    expect(html).toContain(" reasoning</div>");
    expect(html).toContain("turns have no price");
    expect(html).toContain("unknown");
    expect(html).toContain("Top workers");
    expect(html).toContain('data-label="Use"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Filter token and cost trends by model"');
    expect(html).toContain('aria-label="Tokens by day"');
    expect(html).toMatch(/aria-valuetext="[^"]+Combined [\d,]+ In [\d,]+ Out [\d,]+"/);
    expect(html).toContain('stroke-dasharray="6 4"');
    expect(html).toContain('stroke-dasharray="1 4"');
    const { default: Details } = await import("./UsageModelDetails.vue");
    const { summarize } = await import("./usage");
    const model = summarize([{ workspace, report: usage }], "use").models[0]!;
    const details = await renderToString(h(Details, { model }));
    expect(details).toContain("By use");
    expect(details).toContain("By project");
    expect(details).toContain("Top agents");
    expect(details).toContain("Token share");
    expect(details).toMatch(/width:[\d.]+%/);
    expect(html).toContain('aria-sort="descending"');
  } finally {
    store.info = null;
    store.live = false;
    delete store.spaces[workspace];
  }
});

test("Workers shows offline, loading, empty and limited data, with a read-only chat for a closed run", async () => {
  vuePlugin();
  const { h } = await import("vue");
  const { default: Workers } = await import("./Workers.vue");
  const { default: Worker } = await import("./Worker.vue");
  const { mockWorkers, mockWorker } = await import("../dev/mock-workers");
  const workspace = "personal";
  const list = () => renderToString(h(Workers));
  const runs = mockWorkers(workspace);
  const tasks = {
    total: 3, done: 1, at: "2026-01-01",
    items: [
      { text: "Read the brief", state: "done" as const },
      { text: "Check sample rows", state: "doing" as const },
      { text: "Run tests", state: "todo" as const },
    ],
  };
  runs.open[0]!.live!.tasks = tasks;
  const key = runs.closed.find(w => !w.recorded && w.agent !== "old-2")!.key;
  const detail = () => renderToString(h(Worker, { workspace, runKey: key }));
  store.info = { workspace, profile: "test", machine: "laptop", version: "dev", workspaces: [] };
  try {
    receive({ type: "status", agents: [], questions: [] });
    expect(await list()).toContain("Daemon offline");
    store.live = space().live = true;
    expect(await list()).toContain("Loading workers");
    receive({ type: "workers", workers: { open: [], closed: [] } });
    expect(await list()).toContain("No workers yet");
    receive({ type: "workers", workers: runs });
    const html = await list();
    expect(html).toContain("limited data");
    expect(html).toContain("1/3");
    expect(html).toContain("Check sample rows");
    expect(html).not.toContain("Read the brief");
    expect(html).toContain("#/agent/" + runs.open[0]!.agent);
    expect(html).toContain("#/worker/" + encodeURIComponent(key));
    space().run = { key };
    receive({ type: "error", re: "worker", message: "Unknown worker" });
    expect(await detail()).toContain("Unknown worker");
    receive({ type: "worker", worker: { ...mockWorker(workspace, key)!, tasks } });
    receive({ type: "worker_history", key, entries: [{ type: "assistant", ts: "2026-01-01", text: "**finished**" }], more: true });
    const page = await detail();
    expect(page).toContain("<strong>finished</strong>");
    for (const text of ["Read the brief", "Check sample rows", "Run tests", "Done", "In progress", "To do"]) {
      expect(page).toContain(text);
    }
    expect(page).toContain("Load older entries");
    expect(page).not.toContain("<textarea");
    expect(page).not.toContain("Live agent");
    expect(page).toContain("Tokens by turn");
    expect(page).toContain("at API prices");
  } finally {
    store.info = null;
    store.live = false;
    delete store.spaces[workspace];
  }
});

test("hourly usage keeps daemon-local keys, per-agent buckets and accessible chart labels", async () => {
  vuePlugin();
  const { h } = await import("vue");
  const { mockUsage } = await import("../dev/mock-usage");
  const { dateLabel, sectionTrends, summarize, wider } = await import("./usage");
  const { default: Chart } = await import("./UsageChart.vue");
  const workspace = "hour-test";
  const report = mockUsage({ hours: 24 }, new Date(2026, 11, 29, 12).getTime());
  const data = summarize([{ workspace, report }], "model");
  expect(wider(24)).toBeUndefined();
  expect(dateLabel("2026-12-29T04")).toBe("Dec 29 04:00");
  expect(sectionTrends(data.agents, report.days)?.days.map(d => d.day)).toEqual(report.days);
  const html = await renderToString(h(Chart, { title: "Tokens", metric: "tokens", days: data.days, series: data.series }));
  expect(html).toContain("Tokens by hour");
  expect(html).toContain(">Now<");
  expect(html).toContain("Dec 29 00:00");
  receive({ type: "usage", workspace, usage: { ...report, days: report.days.slice(1) } });
  expect(space(workspace).usage[24]?.days).toHaveLength(23);
  delete store.spaces[workspace];
});

test("Usage shows limits and hourly rates independently of the selected date range", async () => {
  vuePlugin();
  const { h } = await import("vue");
  const { default: Usage } = await import("./Usage.vue");
  const workspace = "reports";
  const render = () => renderToString(h(Usage));
  store.info = { workspace, profile: "test", machine: "laptop", version: "dev", workspaces: [] };
  store.live = true;
  try {
    receive({ type: "status", agents: [], questions: [] });
    expect(await render()).toContain("Loading limits");
    const generated = new Date().toISOString();
    receive({ type: "limits", limits: { generated, subscriptions: [] } });
    receive({ type: "burn", burn: { generated, windowMinutes: 60, rows: [] } });
    const empty = await render();
    expect(empty).toContain("No subscription logins");
    expect(empty).toContain("Nothing ran in the last hour");
    receive({ type: "error", re: "limits", message: "Reading failed" });
    expect(await render()).toContain("Reading failed");
    receive({ type: "limits", limits: { generated, subscriptions: [
      { backend: "claude", provider: "demo", label: "Demo", windows: [], note: "No quota source" },
      { backend: "codex", provider: "demo", label: "Test", windows: [{
        name: "week", minutes: 10080, usedPercent: 70, readAt: new Date(Date.now() - 7500_000).toISOString(),
        resetsAt: new Date(Date.now() + 7200_000).toISOString(), pacePercent: 98, projectedPercent: 91,
        risk: "tight", history: [],
      }] },
    ] } });
    receive({ type: "burn", burn: { generated, windowMinutes: 60, rows: [
      { kind: "worker", key: "w1", label: "w1", project: "demo", turns: 2, tokensPerHour: 1200, unpricedTurns: 2,
        models: ["Base"], last: generated, limits: [{ backend: "codex", provider: "demo", window: "week", percentPerHour: 0.02 }] },
    ] } });
    const html = await render();
    expect(html).not.toContain("Reading failed");
    for (const text of ["No quota source", "70% used", "tight", "Projected 91%", "Reading 2h old", "1,200", "unknown", "Base", "Test week 0.02%", "#/worker/w1"]) {
      expect(html).toContain(text);
    }
    const overview = await renderOverview();
    expect(overview).toContain('href="#/usage"');
    expect(overview).toContain("70% used");
  } finally {
    store.info = null;
    store.live = false;
    delete store.spaces[workspace];
  }
});

test("Machine warns at 85% and shows optional sensors only when present", async () => {
  vuePlugin();
  const { h } = await import("vue");
  const { default: Machine } = await import("./Machine.vue");
  const workspace = "health-test";
  const render = () => renderToString(h(Machine, { space: space(workspace) }));
  const machine = {
    host: { os: "linux", cores: 4, memBytes: 1024, diskBytes: 2048 },
    now: { t: new Date().toISOString(), cpuPercent: 84, memPercent: 85, diskPercent: 52 }, history: [],
  };
  try {
    receive({ type: "machine", workspace, machine: { ...machine, now: undefined } });
    expect(await render()).toContain("No machine readings yet");
    receive({ type: "machine", workspace, machine });
    const html = await render();
    expect(html.match(/High/g)).toHaveLength(1);
    expect(html).toContain("Memory over the last 24 hours");
    expect(html).not.toContain("°C");
    receive({ type: "machine", workspace, machine: { ...machine, now: { ...machine.now, watts: 0, celsius: 40 } } });
    expect(await render()).toContain("0 W");
    expect(await render()).toContain("40 °C");
  } finally {
    delete store.spaces[workspace];
  }
});
