import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptEntry } from "../daemon/protocol";
import type { UsageLine } from "../usage/log";
import { MAX_BRIEF, WorkerLog } from "./log";
import { doing, historyPage, listRuns, runEntries, workerDetail, workersReport } from "./report";

const dir = mkdtempSync(join(tmpdir(), "worker-log-"));
afterAll(() => rmSync(dir, { force: true, recursive: true }));

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const at = (daysAgo: number, minutes = 0) => new Date(NOW - daysAgo * 86_400_000 + minutes * 60_000).toISOString();
const run = (agent: string, started: string) => ({ agent, role: "worker" as const, project: "alpha", brief: "\nFix it\nmore", started });
const turn = (t: string, extra: Partial<UsageLine> = {}): UsageLine => ({
  t, agent: "w1", role: "worker", work: "build", project: "alpha", backend: "claude", provider: "anthropic", key: "sonnet", model: "m1", auth: "login",
  input: 10, output: 5, cacheRead: 100, cacheWrite: 1, costUsd: 0.5, costSource: "cli", ms: 60_000, stop: "done", ...extra,
});

describe("worker log", () => {
  test("writes a private line per change; the last one wins after a reload, and the file gets one line per run again", () => {
    const file = join(dir, "a.jsonl");
    const log = new WorkerLog(file, () => NOW);
    log.load();
    log.start(run("w1", at(1)));
    log.start(run("w1", at(1)));
    log.start({ ...run("w2", at(1)), brief: "x".repeat(9000) });
    const pr = { repo: "demo/a", number: 1, url: "https://github.com/demo/a/pull/1" };
    log.update("w1", { pr });
    log.update("w1", { pr });
    log.update("nobody", { pr });
    log.close("w1", { outcome: "done" });
    log.close("w1", { outcome: "failed" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(4);
    const again = new WorkerLog(file, () => NOW);
    again.load();
    expect(again.all()[0]).toMatchObject({ key: `w1@${at(1)}`, title: "Fix it", pr, closed: at(0), outcome: "done" });
    expect(again.open("w1")).toBeUndefined();
    expect(again.open("w2")).toMatchObject({ title: "x".repeat(200), brief: "x".repeat(MAX_BRIEF) });
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("drops runs 30 days after they closed, never an open one, and skips bad lines", () => {
    const file = join(dir, "b.jsonl");
    const line = (agent: string, started: string, closed?: string) => JSON.stringify({ ...run(agent, started), key: `${agent}@${started}`, title: "t", closed }) + "\n";
    writeFileSync(file, line("old", at(40), at(31)) + "not json\n{}\nnull\n" + line("kept", at(40), at(29)) + line("open", at(80)));
    let now = NOW;
    const bad: string[] = [];
    const log = new WorkerLog(file, () => now, (l) => bad.push(l));
    log.load();
    expect(bad).toHaveLength(3);
    expect(log.all().map((r) => r.agent)).toEqual(["kept", "open"]);
    expect(readFileSync(file, "utf8")).not.toContain('"old"');
    // Also while the daemon runs.
    now += 2 * 86_400_000;
    expect(log.all().map((r) => r.agent)).toEqual(["open"]);
  });

  test("a log that cannot be written does not throw", () => {
    const bad: string[] = [];
    const log = new WorkerLog(join(dir, "none", "x.jsonl"), () => NOW, (l) => bad.push(l));
    log.start(run("w1", at(0)));
    expect(log.open("w1")).toBeDefined();
    expect(bad).toHaveLength(1);
  });
});

describe("worker reports", () => {
  const recorded = (agent: string, started: string, closed?: string) => ({ ...run(agent, started), key: `${agent}@${started}`, title: "Fix it", ...(closed ? { closed, outcome: "done" as const } : {}) });

  test("an id that comes back is two runs, each with only its own turns; an open run has its live state", () => {
    const views = listRuns([recorded("w1", at(5), at(4)), recorded("w1", at(1))], [
      turn(at(5, 1)), turn(at(5, 2), { model: "m2", costUsd: undefined }), turn(at(4, -1), { model: "m2" }), turn(at(3)), turn(at(1, 5)), turn(at(1, 6), { agent: "w2" }),
    ], NOW);
    const r = workersReport(views, () => ({ state: "working", pending: 0 }));
    expect(r.open.map((w) => [w.started, w.turns, w.live?.state])).toEqual([[at(1), 1, "working"]]);
    expect(r.closed.map((w) => w.agent)).toEqual(["w1", "w2"].sort((a) => (a === "w2" ? -1 : 1)));
    const old = r.closed.find((w) => w.agent === "w1")!;
    expect(old).toMatchObject({ turns: 3, input: 30, output: 15, cacheRead: 300, cacheWrite: 3, costUsd: 1, unpricedTurns: 1, models: ["m2", "m1"], recorded: true });
    expect(old).not.toHaveProperty("brief");
    expect(old).not.toHaveProperty("live");
  });

  test("turns without a record make closed runs, not for the orchestrator and not when they are old", () => {
    const views = listRuns([recorded("w1", at(2), at(1))], [
      turn(at(9)), turn(at(8), { work: "summary" }), turn(at(0, -5)),
      turn(at(3), { agent: "r1", role: "reviewer", work: "review" }), turn(at(33), { agent: "gone" }),
      turn(at(35), { agent: "long" }), turn(at(20), { agent: "long" }), turn(at(1), { agent: "orch", role: "orchestrator" }),
    ], NOW);
    const r = workersReport(views, () => undefined);
    expect(r.closed.map((w) => [w.agent, w.role, w.recorded, w.started, w.closed, w.title, w.work, w.turns])).toEqual([
      ["w1", "worker", true, at(2), at(1), "Fix it", undefined, 0],
      ["r1", "reviewer", false, at(3), at(3), "", "review", 1],
      ["w1", "worker", false, at(9), at(8), "", "build", 2],
      ["long", "worker", false, at(35), at(20), "", "build", 2],
    ]);
  });

  test("the detail has the brief, the turns oldest first and the totals per model", () => {
    const [v] = listRuns([recorded("w1", at(5), at(4))], [turn(at(5, 9), { model: "m2", costUsd: undefined }), turn(at(5, 1), { input: undefined })], NOW);
    const d = workerDetail(v!, [{ ts: at(5), type: "user", text: "go" }]);
    expect(d.brief).toBe("\nFix it\nmore");
    expect(d.turns).toEqual([
      { t: at(5, 1), model: "m1", work: "build", input: 0, output: 5, cacheRead: 100, cacheWrite: 1, costUsd: 0.5 },
      { t: at(5, 9), model: "m2", work: "build", input: 10, output: 5, cacheRead: 100, cacheWrite: 1 },
    ]);
    expect(Object.keys(d.byModel)).toEqual(["m1", "m2"]);
    expect(d.byModel.m2).toMatchObject({ turns: 1, unpricedTurns: 1 });
  });

  const user = (ts: string, text = ts): TranscriptEntry => ({ ts, type: "user", text });

  test("the chat log has only the run's entries; a usage-only run begins with the input of its first turn", () => {
    const entries = [user(at(6)), user(at(5)), user(at(4)), user(at(3))];
    const [v] = listRuns([recorded("w1", at(5), at(4))], [], NOW);
    expect(runEntries(entries, v!).map((e) => e.ts)).toEqual([at(5), at(4)]);
    const [old] = listRuns([], [turn(at(5), { ms: 10 * 60_000 })], NOW);
    expect(runEntries([user(at(5, -60)), user(at(5, -10)), user(at(5)), user(at(4))], old!).map((e) => e.ts)).toEqual([at(5, -10), at(5)]);
  });

  test("pages go back to the start and lose no entry, also when several have one time", () => {
    const entries = [0, 1, 1, 1, 2, 3].map((m, i) => user(at(1, m), String(i)));
    const got: string[] = [];
    let before: string | undefined;
    for (let more = true; more;) {
      const p = historyPage(entries, before, 3);
      got.unshift(...p.entries.map((e) => (e as { text: string }).text));
      before = p.entries[0]!.ts;
      more = p.more;
    }
    expect(got).toEqual(["0", "1", "2", "3", "4", "5"]);
    expect(historyPage(entries, undefined, 3).entries).toHaveLength(2);
    // One time fills more than a page: all of it comes.
    expect(historyPage(entries, at(1, 2), 1)).toMatchObject({ entries: [{ text: "1" }, { text: "2" }, { text: "3" }], more: true });
    const many = Array.from({ length: 700 }, (_, i) => user(at(1, i)));
    expect(historyPage(many).entries).toHaveLength(200);
    expect(historyPage(many, undefined, 9999).entries).toHaveLength(500);
    expect(historyPage([])).toEqual({ entries: [], more: false });
  });

  test("doing: the last tool call or text, on one short line, with no secret in it", () => {
    const call = (input: unknown): TranscriptEntry => ({ ts: at(0), type: "tool_call", id: "1", name: "Bash", input });
    const end: TranscriptEntry[] = [{ ts: at(0), type: "tool_result", id: "1", output: "x" }, { ts: at(0), type: "turn_end", stopReason: "done" }];
    expect(doing([call({ command: "ls\n -l" }), ...end])).toBe('Bash {"command":"ls\\n -l"}');
    expect(doing([call({}), { ts: at(0), type: "assistant", text: "Now I\nrun   it." }])).toBe("Now I run it.");
    expect(doing([call({})])).toBe("Bash");
    expect(doing([user(at(0))])).toBeUndefined();
    const key = "sk-" + "a".repeat(40);
    // The key starts just before the cut: a cut key must not show either.
    for (const pad of [0, 120]) expect(doing([call({ command: `${"x".repeat(pad)} use ${key}` })])).not.toContain("sk-a");
    expect(doing([call({ command: "y".repeat(999) })])!.length).toBe(160);
  });
});
