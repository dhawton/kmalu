import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntakeItem, Metrics, QueueItem } from "../daemon/protocol";
import { demandParts, demandTable, lastDays, localDay, median, MetricsTracker, PUSH_MS, type DayLine, type DemandInput } from "./metrics";

const at = (y: number, m: number, d: number, h = 10) => new Date(y, m - 1, d, h).getTime();

function intake(p: Partial<IntakeItem> & { url: string }): IntakeItem {
  return {
    kind: "issue", repo: "acme/app", number: 1, title: "t", project: "app", labels: [], assignees: [], author: "sam",
    assignedToMe: false, created: "", updated: "", ...p,
  };
}

function queued(p: Partial<QueueItem> & { id: string }): QueueItem {
  return { project: "app", title: "t", source: { kind: "asked" }, state: "queued", order: 1, addedBy: "user", added: "", ...p };
}

const empty = (): DemandInput => ({ projects: ["app", "web"], intake: [], queue: [], questions: [] });

function tracker(input: () => DemandInput, start = at(2026, 12, 20)) {
  const dir = mkdtempSync(join(tmpdir(), "km-"));
  const file = join(dir, "metrics.jsonl");
  const clock = { t: start };
  const pushes: Metrics[] = [];
  const timers: { fn: () => void; due: number; cancelled: boolean }[] = [];
  const make = () =>
    new MetricsTracker({
      file,
      input,
      push: (m) => pushes.push(m),
      now: () => clock.t,
      later: (fn, ms) => {
        const timer = { fn, due: clock.t + ms, cancelled: false };
        timers.push(timer);
        return () => (timer.cancelled = true);
      },
    });
  const m = make();
  m.load();
  /** Move the clock and run the timers that are due. */
  const advance = (ms: number) => {
    clock.t += ms;
    for (const timer of timers.splice(0)) {
      if (timer.cancelled) continue;
      if (timer.due <= clock.t) timer.fn();
      else timers.push(timer);
    }
  };
  return { m, file, clock, pushes, timers, make, advance };
}

describe("demand parts", () => {
  test("each rule counts 1 per thing, per project, and an unknown project counts as Other", () => {
    const input: DemandInput = {
      projects: ["app", "web"],
      intake: [
        intake({ url: "u/1" }), // incoming
        intake({ url: "u/2" }), // in the queue: not incoming
        intake({ url: "u/3", assignedToMe: true }), // incoming + assigned
        intake({ url: "u/4" }), // only in a done queue item: still incoming
        intake({ url: "u/5", kind: "pr", needsMe: "review" }), // prs
        intake({ url: "u/6", kind: "pr", ci: "failing" }), // prs
        intake({ url: "u/7", kind: "pr", review: "changes_requested", assignedToMe: true }), // prs + assigned
        intake({ url: "u/8", kind: "pr", ci: "passing", review: "approved" }), // nothing
        intake({ url: "u/9", project: "web" }), // web incoming
        intake({ url: "u/10", project: "" }), // Other incoming
        intake({ url: "u/11", project: "gone" }), // Other incoming
      ],
      queue: [
        queued({ id: "q1", source: { kind: "issue", url: "u/2" } }),
        queued({ id: "q2", state: "next" }),
        queued({ id: "q3", state: "working" }),
        queued({ id: "q4", state: "review" }),
        queued({ id: "q5", state: "done", source: { kind: "issue", url: "u/4" } }),
        queued({ id: "q6", state: "dropped" }),
        queued({ id: "q7", project: "web" }),
      ],
      questions: [{ project: "app" }, { project: "" }, { project: "" }],
    };
    const parts = demandParts(input);
    expect(parts.get("app")).toEqual({ incoming: 3, prs: 3, queued: 2, questions: 1, assigned: 2 });
    expect(parts.get("web")).toEqual({ incoming: 1, prs: 0, queued: 1, questions: 0, assigned: 0 });
    expect(parts.get("")).toEqual({ incoming: 2, prs: 0, queued: 0, questions: 2, assigned: 0 });
  });

  test("Other is a row only when it has a non-zero part; rows follow the project order", () => {
    const input = empty();
    const t = tracker(() => input);
    expect(t.m.metrics().demand.map((r) => r.project)).toEqual(["app", "web"]);
    input.questions = [{ project: "" }];
    t.m.changed();
    const rows = t.m.metrics().demand;
    expect(rows.map((r) => r.project)).toEqual(["app", "web", ""]);
    expect(rows[2]).toMatchObject({ score: 1, parts: { questions: 1 } });
  });
});

describe("days", () => {
  test("localDay and lastDays use local time and cross month ends", () => {
    expect(localDay(at(2026, 3, 1, 0))).toBe("2026-03-01");
    expect(lastDays(at(2026, 3, 2), 3)).toEqual(["2026-02-28", "2026-03-01", "2026-03-02"]);
    expect(median([])).toBeUndefined();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(3);
  });

  test("history: 14 values, a missing day takes the last known score before it, before the first line 0", () => {
    const input = empty();
    const t = tracker(() => input);
    const line = (day: string, score: number): DayLine => ({
      day,
      projects: { app: { score, parts: { incoming: score, prs: 0, queued: 0, questions: 0, assigned: 0 }, openIssues: 0, openPrs: 0, started: 0, done: 0, merged: 0, questionsAsked: 0, questionWaitMs: [] } },
    });
    // Today is 2026-12-20. Lines on the 9th (outside the window), 10th, 12th and 15th; the 16th has a line without app.
    writeFileSync(t.file, [line("2026-12-09", 4), line("2026-12-10", 2), line("2026-12-12", 5), line("2026-12-15", 1), { day: "2026-12-16", projects: {} }].map((l) => JSON.stringify(l)).join("\n") + "\n");
    const m = t.make();
    m.load();
    input.intake = [intake({ url: "u/1" }), intake({ url: "u/2" }), intake({ url: "u/3" })];
    m.changed();
    const app = m.metrics().demand.find((r) => r.project === "app")!;
    // Window: 7th .. 20th.
    expect(app.history).toEqual([0, 0, 4, 2, 2, 5, 5, 5, 1, 0, 0, 0, 0, 3]);
    expect(app.history).toHaveLength(14);
    expect(app.history.at(-1)).toBe(app.score);
    // A project with no lines at all.
    expect(m.metrics().demand.find((r) => r.project === "web")!.history).toEqual(Array(14).fill(0));
  });

  test("day roll-over: a new day gets its own line; yesterday keeps its last score and counts", () => {
    const input = empty();
    const t = tracker(() => input, at(2026, 12, 20, 23));
    input.queue = [queued({ id: "q1" }), queued({ id: "q2" })];
    t.m.changed();
    t.m.count("app", "started");
    t.advance(2 * 3_600_000); // 01:00 on the 21st
    input.queue = [queued({ id: "q1" })];
    t.m.changed();
    const days = t.m.days();
    expect(days.map((d) => d.day)).toEqual(["2026-12-20", "2026-12-21"]);
    expect(days[0]!.projects.app).toMatchObject({ score: 2, started: 1 });
    expect(days[1]!.projects.app).toMatchObject({ score: 1, started: 0 });
    const app = t.m.metrics().demand[0]!;
    expect(app.history.slice(-2)).toEqual([2, 1]);
    expect(t.m.metrics().projects[0]).toMatchObject({ project: "app", started14: 1 });
    // The file has one line per day.
    expect(readFileSync(t.file, "utf8").trim().split("\n").map((l) => JSON.parse(l).day)).toEqual(["2026-12-20", "2026-12-21"]);
  });

  test("days older than 90 go, on load and when a day passes", () => {
    const input = empty();
    const t = tracker(() => input);
    const days = lastDays(at(2026, 12, 20), 92); // 2026-09-20 .. 2026-12-20
    writeFileSync(t.file, days.slice(0, 3).map((day) => JSON.stringify({ day, projects: {} })).join("\n") + "\n");
    const m = t.make();
    m.load();
    // 90 days ending today start at days[2].
    expect(m.days().map((d) => d.day)).toEqual([days[2]!]);
    t.clock.t = at(2026, 12, 21);
    m.changed();
    expect(m.days().map((d) => d.day)).toEqual(["2026-12-21"]);
    expect(readFileSync(t.file, "utf8")).not.toContain(days[2]!);
  });
});

describe("tracker", () => {
  test("pushes at most once every 10 s; a change inside the window is sent when it ends; no change, no push", () => {
    const input = empty();
    const t = tracker(() => input);
    t.m.changed();
    expect(t.pushes).toHaveLength(1);
    t.m.changed(); // nothing changed
    expect(t.pushes).toHaveLength(1);
    t.advance(1_000);
    input.questions = [{ project: "app" }];
    t.m.changed();
    input.questions = [{ project: "app" }, { project: "web" }];
    t.m.changed();
    expect(t.pushes).toHaveLength(1);
    expect(t.timers).toHaveLength(1);
    t.advance(PUSH_MS - 1_001);
    expect(t.pushes).toHaveLength(1);
    t.advance(1);
    expect(t.pushes).toHaveLength(2);
    expect(t.pushes[1]!.demand.map((r) => r.score)).toEqual([1, 1]);
    // After a quiet window the next change goes at once.
    t.advance(PUSH_MS);
    input.questions = [];
    t.m.changed();
    expect(t.pushes).toHaveLength(3);
    expect(t.pushes[2]!.updated).toBe(new Date(t.clock.t).toISOString());
    t.m.stop();
  });

  test("counts and question waits persist over a restart; the file is 0600", () => {
    const input = empty();
    input.intake = [intake({ url: "u/1" }), intake({ url: "u/2", kind: "pr", project: "web" })];
    const t = tracker(() => input);
    t.m.changed();
    t.m.count("app", "started");
    t.m.count("app", "done");
    t.m.count("app", "merged");
    t.m.count("web", "questionsAsked");
    t.m.questionAnswered("web", 3_000);
    t.m.questionAnswered("web", 1_000);
    t.m.questionAnswered("web", 2_000);
    t.m.count("", "done");
    expect(statSync(t.file).mode & 0o777).toBe(0o600);

    const again = t.make();
    again.load();
    expect(again.days()).toEqual(t.m.days());
    const stats = again.metrics().projects;
    expect(stats).toEqual([
      { project: "app", openIssues: 1, openPrs: 0, started14: 1, done14: 1, merged14: 1 },
      { project: "web", openIssues: 0, openPrs: 1, started14: 0, done14: 0, merged14: 0, questionWaitMs14: 2_000 },
      { project: "", openIssues: 0, openPrs: 0, started14: 0, done14: 1, merged14: 0 },
    ]);
    // Counts older than 14 days drop out of the stats.
    t.clock.t = at(2027, 1, 3, 10);
    again.changed();
    expect(again.metrics().projects.find((p) => p.project === "app")).toMatchObject({ started14: 0, done14: 0, merged14: 0 });
  });

  test("a broken line is skipped", () => {
    const input = empty();
    const t = tracker(() => input);
    writeFileSync(t.file, `not json\n${JSON.stringify({ day: "2026-12-19", projects: { app: { score: 7 } } })}\n{"day":"bad"}\n`);
    const m = t.make();
    m.load();
    expect(m.days()).toHaveLength(1);
    expect(m.days()[0]!.projects.app).toMatchObject({ score: 7, started: 0, questionWaitMs: [] });
  });
});

describe("demand tool text", () => {
  test("a short table: project, score, parts, change over 14 days", () => {
    const text = demandTable([
      { project: "app", score: 5, parts: { incoming: 2, prs: 1, queued: 1, questions: 0, assigned: 1 }, history: [2, ...Array(12).fill(3), 5] },
      { project: "web", score: 0, parts: { incoming: 0, prs: 0, queued: 0, questions: 0, assigned: 0 }, history: [1, ...Array(12).fill(0), 0] },
      { project: "", score: 1, parts: { incoming: 0, prs: 0, queued: 0, questions: 1, assigned: 0 }, history: [...Array(13).fill(0), 1] },
    ]);
    expect(text.split("\n").slice(0, 4)).toEqual([
      "project  score  incoming  prs  queued  questions  assigned  14 days",
      "app      5      2         1    1       0          1         +3",
      "web      0      0         0    0       0          0         -1",
      "Other    1      0         0    0       1          0         +1",
    ]);
    expect(text).toContain("score = incoming");
    expect(demandTable([])).toContain("no [projects]");
  });
});
