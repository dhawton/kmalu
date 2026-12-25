import { afterEach, expect, test } from "bun:test";
import type { GroupMember } from "../../src/daemon/protocol";
import {
  agents, agentUrl, current, follow, grouped, incoming, projectUrl, questions, receive, shown, space, store,
} from "./store";

const member = (name: string, extra: Partial<GroupMember> = {}): GroupMember => ({
  name, machine: "laptop", local: true, dir: "/w/" + name, state: "online", online: true, grouped: true, ...extra,
});
const status = (workspace: string, agent: string) => ({
  type: "status" as const, workspace,
  agents: [{ id: "orch", role: "orchestrator" as const, state: "idle" as const, pending: 0 }, { id: agent, role: "worker" as const, state: "working" as const, pending: 0 }],
  questions: [{ id: "m1", from: "orch", at: "t", text: "Which one?", options: [] }],
  intake: { items: [{ kind: "issue" as const, repo: "acme/app", number: 1, title: "Same issue", url: "https://github.com/acme/app/issues/1", project: "app", labels: [], assignees: [], author: "a", assignedToMe: false, created: "t", updated: "t" }] },
});

function group() {
  store.info = { workspace: "personal", profile: "personal", machine: "laptop", version: "test",
    workspaces: [member("personal", { own: true }), member("work")] };
}
afterEach(() => {
  store.info = null;
  store.spaces = {};
  store.filter = "";
  follow("");
});

test("each workspace keeps its own data; lists carry the workspace; the filter picks one", () => {
  group();
  expect(grouped.value).toBe(true);
  receive(status("personal", "w1"));
  receive(status("work", "w9"));
  expect(agents.value.map(a => a.workspace + "/" + a.id)).toEqual(["personal/orch", "personal/w1", "work/orch", "work/w9"]);
  expect(questions.value.map(q => q.workspace)).toEqual(["personal", "work"]);
  // The same issue in two workspaces stays two items.
  expect(incoming.value.map(i => i.workspace).sort()).toEqual(["personal", "work"]);
  store.filter = "work";
  expect(shown.value.map(s => s.name)).toEqual(["work"]);
  expect(agents.value.map(a => a.id)).toEqual(["orch", "w9"]);
  receive({ type: "queue", items: [], workspace: "personal" });
  expect(space("work").queue).toEqual([]);
});

test("a message without workspace belongs to the own workspace", () => {
  group();
  receive({ type: "status", agents: [], questions: [] });
  expect(space("personal").ready).toBe(true);
  expect(space("work").ready).toBe(false);
});

test("the followed agent is per workspace: same id elsewhere does not mix in", () => {
  group();
  receive(status("personal", "w1"));
  receive(status("work", "w9"));
  follow("orch", "work");
  expect(current.value?.workspace).toBe("work");
  receive({ type: "history", agent: "orch", workspace: "personal", entries: [{ type: "user", text: "personal", ts: "t" }] });
  expect(store.lines).toHaveLength(0);
  receive({ type: "history", agent: "orch", workspace: "work", entries: [{ type: "user", text: "work", ts: "t" }] });
  expect(store.lines).toEqual([{ type: "user", text: "work", ts: "t" }]);
  receive({ type: "event", agent: "orch", workspace: "personal", event: { type: "text", text: "no" } });
  expect(store.lines).toHaveLength(1);
});

test("a peer that goes offline loses its data and shows the reason", () => {
  group();
  receive(status("work", "w9"));
  receive({ type: "peer", workspace: "work", peer: member("work", { state: "offline", online: false, grouped: false, reason: "the daemon of work stopped" }) });
  expect(space("work").ready).toBe(false);
  expect(space("work").agents).toEqual([]);
  expect(store.info?.workspaces[1]).toMatchObject({ state: "offline", reason: "the daemon of work stopped" });
  receive({ type: "peer", workspace: "work", peer: member("work") });
  expect(store.info?.workspaces[1]?.reason).toBeUndefined();
});

test("links: short for the own workspace, with /w/<name>/ for another", () => {
  group();
  expect(agentUrl("w1")).toBe("#/agent/w1");
  expect(agentUrl("w1", "personal")).toBe("#/agent/w1");
  expect(agentUrl("w1", "work")).toBe("#/w/work/agent/w1");
  expect(projectUrl("", "my work")).toBe("#/w/my%20work/project/");
});
