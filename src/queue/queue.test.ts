import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueueItem } from "../daemon/protocol";
import { checkSource, KEEP_MS, nextLine, prFromUrl, QueueError, queueTable, WorkQueue } from "./queue";

function make(opts: { file?: string; now?: () => number } = {}) {
  const file = opts.file ?? join(mkdtempSync(join(tmpdir(), "kq-")), "queue.json");
  const pushes: QueueItem[][] = [];
  const q = new WorkQueue({ file, projects: () => ["demo", "acme"], onChange: (items) => pushes.push(items), now: opts.now });
  q.load();
  return { q, file, pushes };
}

const ids = (items: QueueItem[]) => items.map((i) => i.id);

describe("work queue", () => {
  test("add: ids count up, defaults, one-line titles, project check", () => {
    const { q, pushes } = make();
    const a = q.add({ project: "demo", title: "  Fix\n the   login  " }, "user");
    expect(a).toMatchObject({ id: "q1", project: "demo", title: "Fix the login", source: { kind: "asked" }, state: "queued", order: 1, addedBy: "user" });
    expect(Date.parse(a.added)).toBeGreaterThan(0);
    const b = q.add({ project: "", title: "x".repeat(300), state: "next" }, "orchestrator");
    expect(b).toMatchObject({ id: "q2", state: "next", order: 1, addedBy: "orchestrator" });
    expect(b.title).toHaveLength(200);
    expect(b.title.endsWith("…")).toBe(true);
    expect(() => q.add({ project: "nope", title: "x" }, "user")).toThrow('unknown project "nope". Projects: demo, acme, or "" for no project');
    expect(() => q.add({ project: "", title: " \n " }, "user")).toThrow("title is empty");
    expect(() => q.add({ project: "", title: "x", state: "working" as "next" }, "user")).toThrow('a new item is "queued" or "next"');
    expect(pushes).toHaveLength(2);
    expect(ids(pushes.at(-1)!)).toEqual(["q2", "q1"]);
  });

  test("the same source URL is refused while the item is open", () => {
    const { q } = make();
    const url = "https://github.com/acme/app/issues/7";
    for (let i = 0; i < 6; i++) q.add({ project: "", title: `filler ${i}` }, "user");
    q.add({ project: "acme", title: "Bug", source: { kind: "issue", url, repo: "acme/app", number: 7 } }, "user");
    expect(() => q.add({ project: "acme", title: "Bug again", source: { kind: "issue", url } }, "orchestrator")).toThrow("already in the queue as q7");
    q.move("q7", { state: "done" });
    expect(q.add({ project: "acme", title: "Bug back", source: { kind: "issue", url } }, "user").id).toBe("q8");
    // Items without a URL are never duplicates.
    q.add({ project: "", title: "filler 0" }, "user");
  });

  test("move: before puts it just before an item of the same state; absent puts it at the end", () => {
    const { q } = make();
    for (const t of ["a", "b", "c", "d"]) q.add({ project: "", title: t, state: "next" }, "user");
    q.move("q4", { before: "q1" });
    expect(ids(q.list({ state: "next" }))).toEqual(["q4", "q1", "q2", "q3"]);
    q.move("q4", {});
    expect(ids(q.list({ state: "next" }))).toEqual(["q1", "q2", "q3", "q4"]);
    q.move("q1", { before: "q4" });
    expect(ids(q.list({ state: "next" }))).toEqual(["q2", "q3", "q1", "q4"]);
    expect(q.list({ state: "next" }).map((i) => i.order)).toEqual([1, 2, 3, 4]);
    // A state change with before: into the other state, at that place.
    q.add({ project: "", title: "e" }, "user");
    q.add({ project: "", title: "f" }, "user");
    q.move("q3", { state: "queued", before: "q6" });
    expect(ids(q.list({ state: "queued" }))).toEqual(["q5", "q3", "q6"]);
    q.move("q2", { state: "queued" });
    expect(ids(q.list({ state: "queued" }))).toEqual(["q5", "q3", "q6", "q2"]);
    expect(() => q.move("q1", { before: "q5" })).toThrow("q5 is queued, not next: before must name an item in the same state");
    expect(() => q.move("q1", { before: "q1" })).toThrow("q1 cannot go before itself");
    expect(() => q.move("q9", { state: "next" })).toThrow("unknown queue item q9");
    expect(() => q.move("q1", { before: "q9" })).toThrow("unknown queue item q9");
    expect(() => q.move("q1", { state: "working" })).toThrow("only task_start (with queue) makes an item working");
    expect(() => q.move("q1", { state: "nope" as "next" })).toThrow('unknown state "nope"');
  });

  test("done and dropped get a done time; moving back clears it", () => {
    const { q } = make();
    q.add({ project: "", title: "a" }, "user");
    expect(q.move("q1", { state: "dropped" }).done).toBeDefined();
    expect(q.move("q1", { state: "done" }).done).toBeDefined();
    expect(q.move("q1", { state: "next" }).done).toBeUndefined();
  });

  test("list: sorted by state, then order; filters", () => {
    const { q } = make();
    q.add({ project: "demo", title: "a" }, "user");
    q.add({ project: "acme", title: "b", state: "next" }, "user");
    q.add({ project: "demo", title: "c" }, "user");
    q.move("q3", { state: "review" });
    q.add({ project: "", title: "d" }, "user");
    q.start("q4", "t-4", "t-4");
    q.move("q1", { state: "done" });
    expect(ids(q.list())).toEqual(["q4", "q3", "q2", "q1"]);
    expect(ids(q.list({ project: "demo" }))).toEqual(["q3", "q1"]);
    expect(ids(q.list({ project: "" }))).toEqual(["q4"]);
    expect(ids(q.list({ state: "next" }))).toEqual(["q2"]);
    // Copies: changing a listed item does not change the queue.
    q.list()[0]!.title = "changed";
    expect(q.get("q4")!.title).toBe("d");
  });

  test("saved with mode 0600 and kept over a reload; ids are never reused, also after pruning", () => {
    let now = Date.parse("2030-01-01T00:00:00Z");
    const { q, file } = make({ now: () => now });
    q.add({ project: "demo", title: "a" }, "user");
    q.add({ project: "", title: "b", source: { kind: "plan", file: "plans/b.md" } }, "orchestrator");
    q.move("q2", { state: "done" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved).toMatchObject({ v: 1, next: 3 });
    expect(make({ file, now: () => now }).q.list()).toEqual(q.list());

    // 30 days later the done item goes, on load and on the next change. Its id stays used.
    now += KEEP_MS + 1;
    const again = make({ file, now: () => now }).q;
    expect(ids(again.list())).toEqual(["q1"]);
    expect(JSON.parse(readFileSync(file, "utf8")).items).toHaveLength(1);
    expect(again.add({ project: "", title: "c" }, "user").id).toBe("q3");
    // An open item is never pruned, however old.
    expect(again.get("q1")).toBeDefined();
  });

  test("a file without next still never reuses an id", () => {
    const file = join(mkdtempSync(join(tmpdir(), "kq-")), "queue.json");
    const at = new Date().toISOString();
    writeFileSync(file, JSON.stringify({ items: [{ id: "q9", project: "", title: "x", source: { kind: "asked" }, state: "queued", order: 1, addedBy: "user", added: at }] }));
    expect(make({ file }).q.add({ project: "", title: "y" }, "user").id).toBe("q10");
    writeFileSync(file, "{ broken");
    expect(() => make({ file })).toThrow("cannot read");
  });

  test("task links: start, PR, close to review, done or back to next; failure and resume", () => {
    const { q } = make();
    for (const t of ["a", "b", "c", "d"]) q.add({ project: "demo", title: t }, "user");
    expect(q.checkStart("q9")).toBe("unknown queue item q9");
    q.start("q1", "demo-1", "demo-1");
    expect(q.get("q1")).toMatchObject({ state: "working", task: "demo-1", agent: "demo-1" });
    expect(q.get("q1")!.started).toBeDefined();
    expect(q.checkStart("q1")).toBe("queue item q1 is working already (task demo-1)");

    // A PR from ship shows on the item at once; at close it goes to review.
    const pr = { repo: "acme/app", number: 5, url: "https://github.com/acme/app/pull/5" };
    q.setPr("demo-1", pr);
    expect(q.get("q1")!.pr).toEqual(pr);
    expect(q.taskClosed("demo-1", { finished: false })).toBe("review");
    expect(q.get("q1")).toMatchObject({ state: "review", pr });

    // Finished without a PR: done.
    q.start("q2", "demo-2", "demo-2");
    expect(q.taskClosed("demo-2", { finished: true })).toBe("done");
    expect(q.get("q2")!.done).toBeDefined();

    // Cancelled (closed without a done report): back to next, unlinked.
    q.start("q3", "demo-3", "demo-3");
    expect(q.taskClosed("demo-3", { finished: false })).toBe("next");
    expect(q.get("q3")).toMatchObject({ state: "next" });
    expect(q.get("q3")!.task).toBeUndefined();
    expect(q.taskClosed("demo-3", { finished: true })).toBeUndefined();

    // Failed worker: back to next, still linked; it runs again: working.
    q.start("q4", "demo-4", "demo-4");
    q.taskFailed("demo-4");
    expect(q.get("q4")).toMatchObject({ state: "next", task: "demo-4" });
    q.taskResumed("demo-4");
    expect(q.get("q4")!.state).toBe("working");
    q.taskFailed("demo-4");
    // Closed while failed, with a PR found at close: review.
    expect(q.taskClosed("demo-4", { pr, finished: false })).toBe("review");
    expect(q.taskClosed("nobody", { finished: true })).toBeUndefined();
  });

  test("sources are checked", () => {
    expect(checkSource({ kind: "pr", url: "https://github.com/a/b/pull/1", repo: "a/b", number: 1, extra: 1 })).toEqual({ kind: "pr", url: "https://github.com/a/b/pull/1", repo: "a/b", number: 1 });
    expect(() => checkSource({ kind: "mail" })).toThrow(QueueError);
    expect(() => checkSource({ kind: "issue", url: "javascript:alert(1)" })).toThrow("source.url must be an http(s) URL");
    expect(() => checkSource({ kind: "issue", repo: "nope" })).toThrow('source.repo must be "owner/name"');
    expect(() => checkSource({ kind: "issue", number: 0 })).toThrow("source.number");
    expect(() => checkSource({ kind: "plan", file: "../x.md" })).toThrow("source.file");
    expect(() => checkSource({ kind: "plan", file: "/etc/x.md" })).toThrow("source.file");
    expect(() => checkSource("issue")).toThrow("source must be an object");
  });

  test("PR URLs, the Next line and the text table", () => {
    expect(prFromUrl("https://github.com/acme/app/pull/12\n")).toEqual({ repo: "acme/app", number: 12, url: "https://github.com/acme/app/pull/12" });
    expect(prFromUrl("gh said: nothing")).toBeUndefined();

    const { q } = make();
    expect(nextLine(q.list())).toBeNull();
    expect(queueTable([])).toBe("the queue is empty");
    q.add({ project: "demo", title: "Later" }, "user");
    q.add({ project: "", title: "Soon", state: "next" }, "user");
    expect(nextLine(q.list())).toBe("Next: q2 Soon · q1 Later (demo)");
    q.add({ project: "", title: "c" }, "user");
    q.add({ project: "", title: "d" }, "user");
    expect(nextLine(q.list())).toBe("Next: q2 Soon · q1 Later (demo) · q3 c · +1 more");

    q.add({ project: "acme", title: "Bug", source: { kind: "issue", url: "https://github.com/acme/app/issues/7", repo: "acme/app", number: 7 } }, "user");
    q.start("q5", "acme-1", "acme-1");
    q.setPr("acme-1", { repo: "acme/app", number: 8, url: "https://github.com/acme/app/pull/8" });
    expect(queueTable(q.list())).toBe([
      "id  state    project  title  source      task",
      "q5  working  acme     Bug    acme/app#7  task acme-1, PR acme/app#8",
      "q2  next     -        Soon   asked       -",
      "q1  queued   demo     Later  asked       -",
      "q3  queued   -        c      asked       -",
      "q4  queued   -        d      asked       -",
    ].join("\n"));
  });
});
