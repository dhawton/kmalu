import { expect, test } from "bun:test";
import { renderToString } from "vue/server-renderer";
import Markdown from "./Markdown";
import { current, follow, receive, store } from "./store";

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
