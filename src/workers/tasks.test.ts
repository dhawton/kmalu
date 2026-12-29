import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptEntry } from "../daemon/protocol";
import { SessionStore } from "../session/store";
import { taskList, TaskReader } from "./tasks";

const dir = mkdtempSync(join(tmpdir(), "tasks-"));
afterAll(() => rmSync(dir, { force: true, recursive: true }));

let n = 0;
const ts = (i: number) => new Date(Date.parse("2026-12-29T12:00:00.000Z") + i * 1000).toISOString();
const call = (name: string, input: unknown, id = `c${n}`): TranscriptEntry => ({ ts: ts(++n), type: "tool_call", id, name, input });
const result = (id: string, output: string, isError?: boolean): TranscriptEntry => ({ ts: ts(++n), type: "tool_result", id, output, ...(isError ? { isError } : {}) });
const create = (id: string, subject: string) => [call("TaskCreate", { subject, description: "d" }, `new-${id}`), result(`new-${id}`, `Task #${id} created successfully: ${subject}`)];
const short = (entries: TranscriptEntry[]) => taskList(entries)?.items.map((i) => `${i.state} ${i.text}`);

test("TodoWrite: the last call has the whole list", () => {
  const todos = (...states: string[]) => call("TodoWrite", { todos: states.map((status, i) => ({ content: `Step ${i + 1}`, status, activeForm: "Doing" })) });
  const last = todos("completed", "in_progress", "pending");
  expect(taskList([todos("pending"), last, call("Bash", { command: "ls" })])).toEqual({
    items: [{ text: "Step 1", state: "done" }, { text: "Step 2", state: "doing" }, { text: "Step 3", state: "todo" }], done: 1, total: 3, at: last.ts,
  });
  expect(taskList([last, todos()])).toBeUndefined();
});

test("update_plan (Codex): the last call has the whole plan, in both spellings of the state", () => {
  expect(short([call("update_plan", { plan: [{ step: "Read", status: "completed" }, { step: "Write", status: "inProgress" }, { step: "Test", status: "in_progress" }, { step: "Ship", status: "pending" }] })]))
    .toEqual(["done Read", "doing Write", "doing Test", "todo Ship"]);
});

test("TaskCreate and TaskUpdate: ids come from the results; failed calls and unknown ids change nothing", () => {
  const entries = [...create("1", "One"), ...create("2", "Two"), ...create("3", "Three"),
    call("TaskCreate", { subject: "Failed" }, "bad"), result("bad", "Task #9 created successfully", true),
    call("TaskUpdate", { taskId: "1", status: "completed" }), call("TaskUpdate", { taskId: "2", status: "in_progress", subject: "Two b" }),
    call("TaskUpdate", { taskId: "3", status: "deleted" }), call("TaskUpdate", { taskId: "7", status: "completed" })];
  expect(short(entries)).toEqual(["done One", "doing Two b"]);
  // The ids start again: a new session with a new list.
  expect(short([...entries, ...create("1", "Fresh")])).toEqual(["todo Fresh"]);
  // Another tool after a model change takes over.
  expect(short([...entries, call("update_plan", { plan: [{ step: "Plan", status: "pending" }] })])).toEqual(["todo Plan"]);
  expect(short([call("TodoWrite", { todos: [{ content: "Old", status: "pending" }] }), ...create("1", "New")])).toEqual(["todo New"]);
});

test("no list and odd inputs give nothing; long texts are cut and keys are masked", () => {
  for (const input of [null, "x", {}, { todos: "x" }, { todos: [null, 5, { content: 5 }, { content: " " }] }]) expect(taskList([call("TodoWrite", input)])).toBeUndefined();
  expect(taskList([call("Read", { todos: [{ content: "x", status: "pending" }] })])).toBeUndefined();
  const key = "ghp_" + "a1B2".repeat(9);
  const items = taskList([call("TodoWrite", { todos: [{ content: "x".repeat(900), status: "pending" }, { content: `Use ${key}`, status: "pending" }] })])!.items;
  expect(items[0]!.text.length).toBeLessThanOrEqual(200);
  expect(items[1]!.text).not.toContain(key);
});

test("the reader takes only what is new, only the run's own entries, and waits for a whole line", () => {
  const store = new SessionStore(dir, "w1");
  const write = (e: TranscriptEntry) => appendFileSync(store.path, JSON.stringify(e) + "\n");
  const reader = new TaskReader();
  const old = call("TodoWrite", { todos: [{ content: "Earlier run", status: "pending" }] });
  const run = { key: "w1@x", started: ts(n + 1) };
  expect(reader.read(run, store)).toBeUndefined();
  write(old);
  expect(reader.read(run, store)).toBeUndefined();
  const [made, done] = create("1", "Žiga's step") as [TranscriptEntry, TranscriptEntry];
  write(made);
  // The text of a call to another tool is not a list.
  write(call("Bash", { command: `echo '"name":"TodoWrite"'` }));
  expect(reader.read(run, store)).toBeUndefined();
  write(done);
  expect(reader.read(run, store)).toMatchObject({ items: [{ text: "Žiga's step", state: "todo" }], total: 1, done: 0 });
  const update = JSON.stringify(call("TaskUpdate", { taskId: "1", status: "completed" })) + "\n";
  appendFileSync(store.path, update.slice(0, 40));
  expect(reader.read(run, store)!.done).toBe(0);
  appendFileSync(store.path, update.slice(40));
  expect(reader.read(run, store)!.done).toBe(1);
  // A forgotten run is read again from the start, with the same answer.
  reader.keep(new Set());
  expect(reader.read(run, store)).toEqual(taskList(store.read().filter((e) => e.ts >= run.started)));
});
