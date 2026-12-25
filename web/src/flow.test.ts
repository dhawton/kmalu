import { expect, test } from "bun:test";
import type { AgentStatus, IntakeItem, QueueItem, QueueState } from "../../src/daemon/protocol";
import { board, incomingItems, pullRequests } from "./flow";
import { incoming, receive, space } from "./store";

const now = Date.parse("2026-03-20T12:00:00Z");
const ago = (hours: number) => new Date(now - hours * 3600000).toISOString();
const projects = [{ name: "work" }, { name: "demo" }];

function task(id: string, state: QueueState, extra: Partial<QueueItem> = {}): QueueItem {
  return { id, title: id, project: "demo", state, order: 0, added: ago(48), addedBy: "user", source: { kind: "asked" }, ...extra };
}
function item(number: number, extra: Partial<IntakeItem> = {}): IntakeItem {
  return { kind: "pr", project: "demo", repo: "demo/tools", number, url: "https://github.com/demo/tools/pull/" + number,
    title: "Test", author: "demo", assignees: [], assignedToMe: false, labels: [], created: ago(24), updated: ago(number), ...extra };
}

test("board keeps project order, sorts within columns and ages out completed work after 24 hours", () => {
  const queue = [
    task("q1", "done", { done: ago(23) }), task("q2", "done", { done: ago(24) }), task("q3", "dropped"),
    task("q4", "queued", { order: 2 }), task("q5", "next", { order: 1 }), task("q6", "queued"), task("q7", "next"),
    task("q8", "working"), task("q9", "review"),
  ];
  const rows = board(projects, queue, [], [item(1)], now);
  expect(rows.map(r => [r.name, r.count])).toEqual([["work", 0], ["demo", 8]]);
  const { done, working, next, queued, incoming } = rows[1]!.slots;
  expect(done.map(c => c.key)).toEqual(["q1"]);
  expect(working.map(c => c.key)).toEqual(["q8", "q9"]);
  expect(next.map(c => c.key)).toEqual(["q7", "q5"]);
  expect(queued.map(c => c.key)).toEqual(["q6", "q4"]);
  expect(incoming[0]?.incoming).toEqual(item(1));
  expect(board(projects, queue, [], [], now + 3600000)[1]!.slots.done).toBeEmpty();
});

test("only unlinked workers with a task get a separate card, including Other when needed", () => {
  const worker: AgentStatus = { id: "w1", role: "worker", task: "Test", state: "working", pending: 0 };
  const agents: AgentStatus[] = [worker, { ...worker, id: "w2" }, { ...worker, id: "w3", task: undefined },
    { ...worker, role: "orchestrator", id: "orch" }];
  const rows = board(projects, [task("q1", "working", { agent: "w1", task: "t1" })], agents, [], now);
  expect(rows.map(r => r.name)).toEqual(["work", "demo", ""]);
  expect(rows[1]!.slots.working.map(c => c.key)).toEqual(["q1"]);
  expect(rows[2]!.slots.working.map(c => c.worker?.id)).toEqual(["w2"]);
});

test("Incoming excludes queue sources and resulting PRs, while PRs still show every pull request", () => {
  const issue = item(1, { kind: "issue", url: "https://github.com/demo/tools/issues/1" });
  const pr = item(2);
  const items = [issue, pr, item(3)];
  const queue = [task("q1", "review", { source: { kind: "issue", url: issue.url }, pr })];
  expect(incomingItems(items, queue)).toEqual([item(3)]);
  expect(pullRequests(items)).toEqual([pr, item(3)]);
});

test("Incoming prioritizes assignment, PRs prioritize requests, and recent updates break ties", () => {
  const items = [item(1), item(7, { needsMe: "lgtm" }), item(4, { needsMe: "review" }), item(2),
    item(8, { assignedToMe: true })];
  expect(incomingItems(items, []).map(i => i.number)).toEqual([8, 4, 7, 1, 2]);
  expect(pullRequests(items).map(i => i.number)).toEqual([4, 7, 1, 2, 8]);
});

test("queue and intake pushes update the initial status and a fresh status clears stale data", () => {
  const status = { type: "status" as const, agents: [], questions: [] };
  const pr = item(1);
  receive({ ...status, projects: [{ name: "demo", repos: [pr.repo] }], intake: { items: [pr] } });
  expect(space().projects[0]?.name).toBe("demo");
  expect(incoming.value).toEqual([{ ...pr, workspace: "" }]);
  receive({ type: "queue", items: [task("q1", "queued", { source: { kind: "pr", url: pr.url } })] });
  expect(incoming.value).toBeEmpty();
  receive({ type: "intake", intake: { items: [pr, item(2)], error: "Offline" } });
  expect(incoming.value).toEqual([{ ...item(2), workspace: "" }]);
  expect(space().intake.error).toBe("Offline");
  receive(status);
  expect(space().projects).toBeEmpty();
  expect(space().queue).toBeEmpty();
  expect(incoming.value).toBeEmpty();
});
