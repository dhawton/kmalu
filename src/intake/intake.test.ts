import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../config";
import type { IntakeState } from "../daemon/protocol";
import { makeConfig } from "../testing/config";
import fixture from "./fixtures/search.json";
import prFixture from "./fixtures/pr-states.json";
import { ghSource, MAX_RESULTS, prStateQuery, prStates, SEARCH_QUERY, searchAll, toItem, type Exec, type IntakeSource, type PrStateResponse, type SearchNode, type SearchResponse } from "./github";
import { Intake, sortItems } from "./intake";
import { projectOf, projectRepos, repoFromRemote } from "./repos";

const page = fixture as SearchResponse;
const nodes = page.data!.search!.nodes as SearchNode[];
const byNumber = (n: number) => nodes.find((x) => x.number === n)!;

const exec: Exec = async (cmd, cwd) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
};

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function repo(path: string, origin?: string) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q");
  if (origin) git(path, "remote", "add", "origin", origin);
}

/** A workspace: "app" (ssh remote), "suite" (umbrella of two https repos), "notes" (no remote). */
function workspace(intake: unknown[] = []): Config {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ki-")));
  repo(join(dir, "app"), "git@github.com:acme/app.git");
  repo(join(dir, "suite", "api"), "https://github.com/acme/suite-api.git");
  repo(join(dir, "suite", "web"), "https://github.com/acme/suite-web");
  mkdirSync(join(dir, "suite", "docs")); // not a repo
  repo(join(dir, "notes"));
  mkdirSync(join(dir, ".kmalu"));
  return makeConfig(
    {
      providers: ["openai"],
      projects: {
        app: { folder: join(dir, "app") },
        suite: { folder: join(dir, "suite"), umbrella: true },
        notes: { folder: join(dir, "notes") },
      },
      intake,
    },
    dir,
  );
}

/** A source that answers each query from a map of pages (by query, then by cursor). Counts calls. */
function fakeSource(pages: Record<string, SearchResponse[]>) {
  const calls: { query: string; after?: string }[] = [];
  let fail: string | null = null;
  const source: IntakeSource = {
    async search(query, after) {
      calls.push({ query, after });
      if (fail) throw new Error(fail);
      const list = pages[query] ?? [];
      const i = after ? Number(after) : 0;
      const p = list[i];
      if (!p) throw new Error(`no page ${i} for ${query}`);
      return p;
    },
  };
  return { source, calls, failWith: (m: string | null) => (fail = m) };
}

function respond(ns: SearchNode[], next?: string, viewer = "alex"): SearchResponse {
  return { data: { viewer: { login: viewer }, search: { pageInfo: { hasNextPage: !!next, endCursor: next ?? null }, nodes: ns } } };
}

function makeIntake(config: Config, source: IntakeSource, more: { onChange?: (s: IntakeState) => void } = {}) {
  return new Intake({
    config,
    file: join(config.dir, ".kmalu", "projects.json"),
    source,
    exec,
    intervalMs: 0,
    onChange: more.onChange ?? (() => {}),
    now: () => new Date("2026-12-25T10:00:00Z"),
  });
}

describe("the GraphQL query", () => {
  test("asks for no body, description or comments, and no text field but the title", () => {
    for (const f of ["body", "bodyText", "bodyHTML", "comments", "description", "reviews", "timelineItems", "message"]) {
      expect(SEARCH_QUERY).not.toMatch(new RegExp(`\\b${f}\\b`));
    }
    expect(SEARCH_QUERY).toContain("search(query: $q, type: ISSUE, first: 100, after: $after)");
    expect(SEARCH_QUERY).toContain("statusCheckRollup { state }");
  });

  test("ghSource runs gh api graphql with the query, the search text and the cursor", async () => {
    const cmds: string[][] = [];
    const fake: Exec = async (cmd) => {
      cmds.push(cmd);
      return { code: 0, out: JSON.stringify(page), err: "" };
    };
    const s = ghSource(fake, "/ws");
    await s.search("is:pr author:@me");
    await s.search("is:pr author:@me", "abc");
    expect(cmds[0]).toEqual(["gh", "api", "graphql", "-f", `query=${SEARCH_QUERY}`, "-f", "q=is:pr author:@me"]);
    expect(cmds[1]!.slice(-2)).toEqual(["-f", "after=abc"]);
  });

  test("a failed gh call throws one line with GitHub's message", async () => {
    const fake: Exec = async () => ({ code: 1, out: JSON.stringify({ errors: [{ message: "Bad\nsearch" }] }), err: "gh: error" });
    await expect(ghSource(fake, "/ws").search("x")).rejects.toThrow("gh api graphql failed: Bad search");
    const noJson: Exec = async () => ({ code: 4, out: "", err: "HTTP 401: Bad credentials\n" });
    await expect(ghSource(noJson, "/ws").search("x")).rejects.toThrow("HTTP 401: Bad credentials");
  });
});

describe("items", () => {
  test("an issue: labels, milestone, assignees, assigned to me (any case), title on one line", () => {
    expect(toItem(byNumber(7), "alex")).toEqual({
      kind: "issue",
      repo: "acme/app",
      number: 7,
      title: "Login page breaks on narrow screens",
      url: "https://github.com/acme/app/issues/7",
      project: "",
      labels: ["bug", "ui"],
      milestone: "v2",
      assignees: ["Alex"],
      author: "sam",
      assignedToMe: true,
      created: "2026-12-01T09:00:00Z",
      updated: "2026-12-20T09:00:00Z",
    });
  });

  test("PRs: CI, review, mergeable and needsMe", () => {
    expect(toItem(byNumber(12), "alex")).toMatchObject({ kind: "pr", draft: false, ci: "passing", review: "review_required", mergeable: "yes", needsMe: "lgtm" });
    expect(toItem(byNumber(13), "alex")).toMatchObject({ ci: "failing", review: "changes_requested", mergeable: "no", needsMe: "review" });
    const draft = toItem(byNumber(3), "alex")!;
    expect(draft).toMatchObject({ draft: true, ci: "pending", review: "none", mergeable: "unknown" });
    expect(draft.needsMe).toBeUndefined();
    const approved = toItem(byNumber(4), "alex")!;
    expect(approved).toMatchObject({ ci: "none", review: "approved" });
    expect(approved.needsMe).toBeUndefined();
    const ghost = toItem(byNumber(9), "alex")!;
    expect(ghost).toMatchObject({ ci: "failing", author: "" });
    expect(ghost.needsMe).toBeUndefined();
    // Another viewer: no needsMe from someone else's PR.
    expect(toItem(byNumber(12), "sam")!.needsMe).toBe("review");
    expect(toItem(byNumber(12), "kim")!.needsMe).toBeUndefined();
  });

  test("lgtm needs passing CI, not approved, not draft, open", () => {
    const base = byNumber(12);
    expect(toItem({ ...base, commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] } }, "alex")!.needsMe).toBeUndefined();
    expect(toItem({ ...base, reviewDecision: "APPROVED" }, "alex")!.needsMe).toBeUndefined();
    expect(toItem({ ...base, isDraft: true }, "alex")!.needsMe).toBeUndefined();
    expect(toItem({ ...base, prState: "MERGED" }, "alex")!.needsMe).toBeUndefined();
    expect(toItem({ ...base, reviewDecision: null }, "alex")!.needsMe).toBe("lgtm");
  });

  test("an empty or unknown node is skipped", () => {
    expect(toItem({}, "alex")).toBeNull();
    expect(toItem({ ...byNumber(7), __typename: "Discussion" }, "alex")).toBeNull();
  });

  test("searchAll follows pages up to 300 results", async () => {
    const many = (from: number) => Array.from({ length: 100 }, (_, i) => ({ ...byNumber(7), number: from + i, url: `https://github.com/acme/app/issues/${from + i}` }));
    const { source, calls } = fakeSource({ q: [respond(many(0), "1"), respond(many(100), "2"), respond(many(200), "3"), respond(many(300))] });
    const r = await searchAll(source, "q");
    expect(r.nodes.length).toBe(MAX_RESULTS);
    expect(r.viewer).toBe("alex");
    expect(calls.map((c) => c.after)).toEqual([undefined, "1", "2"]);
  });

  test("a page with GraphQL errors and no data fails the search", async () => {
    const source: IntakeSource = { search: async () => ({ data: null, errors: [{ message: "rate limited" }] }) };
    await expect(searchAll(source, "q")).rejects.toThrow('search "q" failed: rate limited');
  });
});

describe("project repos", () => {
  test("remote URL forms", () => {
    expect(repoFromRemote("git@github.com:acme/app.git\n")).toBe("acme/app");
    expect(repoFromRemote("ssh://git@github.com/acme/app.git")).toBe("acme/app");
    expect(repoFromRemote("ssh://git@github.com:22/acme/app")).toBe("acme/app");
    expect(repoFromRemote("https://github.com/acme/app.git")).toBe("acme/app");
    expect(repoFromRemote("https://bot@github.com/acme/app/")).toBe("acme/app");
    expect(repoFromRemote("git://github.com/acme/app")).toBe("acme/app");
    expect(repoFromRemote("/local/path/app")).toBeNull();
    expect(repoFromRemote("https://github.com/acme")).toBeNull();
  });

  test("each project with its origin repos, umbrella children included, in kmalu.toml order", async () => {
    const config = workspace();
    const p = await projectRepos(config, exec);
    expect(p).toEqual([
      { name: "app", repos: ["acme/app"] },
      { name: "suite", repos: ["acme/suite-api", "acme/suite-web"] },
      { name: "notes", repos: [] },
    ]);
    expect(projectOf(p, "ACME/Suite-Web")).toBe("suite");
    expect(projectOf(p, "other/lib")).toBe("");
  });
});

describe("Intake", () => {
  test("no [[intake]] blocks: no polling, items [], but the projects are found", async () => {
    const config = workspace();
    const { source, calls } = fakeSource({});
    const i = makeIntake(config, source);
    expect(i.projects.map((p) => p.repos)).toEqual([[], [], []]);
    await i.refresh();
    expect(calls).toEqual([]);
    expect(i.state).toEqual({ items: [] });
    expect(i.projects[1]!.repos).toEqual(["acme/suite-api", "acme/suite-web"]);
    expect(i.list()).toContain("no [[intake]] blocks");
  });

  test("several queries merge to one item per url; projects from remotes; a block's project wins; sorted", async () => {
    const config = workspace([{ query: "mine" }, { query: "notes", project: "notes" }]);
    const { source } = fakeSource({ mine: [page], notes: [respond([byNumber(9), byNumber(12)])] });
    const pushes: IntakeState[] = [];
    const i = makeIntake(config, source, { onChange: (s) => pushes.push(s) });
    await i.refresh();
    expect(pushes.length).toBe(1);
    const s = i.state;
    expect(s.fetched).toBe("2026-12-25T10:00:00.000Z");
    expect(s.error).toBeUndefined();
    expect(s.items.map((x) => `${x.repo}#${x.number}`)).toEqual([
      "acme/app#7", // assigned to me
      "acme/app#13", // needs me (review), newer
      "acme/app#12", // needs me (lgtm)
      "acme/suite-api#3", // then by updated, newest first
      "acme/suite-web#4",
      "other/lib#9",
    ]);
    expect(new Set(s.items.map((x) => x.url)).size).toBe(s.items.length);
    const project = Object.fromEntries(s.items.map((x) => [`${x.repo}#${x.number}`, x.project]));
    expect(project).toEqual({
      "acme/app#7": "app",
      "acme/app#13": "app",
      "acme/app#12": "notes", // the second block names a project: it wins
      "acme/suite-api#3": "suite",
      "acme/suite-web#4": "suite",
      "other/lib#9": "notes",
    });
    expect(i.list({ kind: "pr", project: "suite" })).toContain("acme/suite-api#3");
    expect(i.list({ kind: "pr", project: "suite" })).not.toContain("acme/app");
    expect(i.list({ kind: "issue" })).toMatch(/issue +acme\/app#7 +app {2}Login page breaks on narrow screens {2}\[assigned to you\]/);
    expect(i.list({ project: "app" })).toContain("[your review asked, ci failing, changes requested, conflicts]");
  });

  test("a reload remaps cached items and an in-flight poll without moving explicit pins", async () => {
    const config = workspace([{ query: "mine" }, { query: "notes", project: "notes" }]);
    const initial = makeIntake(config, fakeSource({ mine: [page], notes: [respond([byNumber(12)])] }).source);
    await initial.refresh();
    const waiting = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const intake = makeIntake(config, {
      async search(query) {
        if (query === "mine") return page;
        waiting.resolve();
        await finish.promise;
        return respond([byNumber(12)]);
      },
    });
    const polling = intake.refresh();
    await waiting.promise;
    intake.setProjects([{ name: "suite", repos: ["acme/app"] }, { name: "notes", repos: [] }]);
    const check = () => {
      expect(intake.state.items.find((i) => i.number === 7)?.project).toBe("suite");
      expect(intake.state.items.find((i) => i.number === 12)?.project).toBe("notes");
    };
    check();
    finish.resolve();
    await polling;
    check();
  });

  test("sortItems: assigned, then needsMe, then newest", () => {
    const a = toItem(byNumber(4), "alex")!;
    const b = { ...a, url: "b", updated: "2026-12-24T00:00:00Z" };
    const c = { ...a, url: "c", needsMe: "review" as const, updated: "2026-01-01T00:00:00Z" };
    const d = { ...a, url: "d", assignedToMe: true, updated: "2025-01-01T00:00:00Z" };
    expect(sortItems([a, b, c, d]).map((x) => x.url)).toEqual(["d", "c", "b", a.url]);
  });

  test("saved in .kmalu/projects.json (0600) and loaded at start, before any poll", async () => {
    const config = workspace([{ query: "mine" }]);
    const { source } = fakeSource({ mine: [page] });
    const i = makeIntake(config, source);
    await i.refresh();
    const file = join(config.dir, ".kmalu", "projects.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.v).toBe(1);
    expect(saved.projects[0]).toEqual({ name: "app", repos: ["acme/app"] });
    expect(JSON.stringify(saved)).not.toMatch(/"body/);

    const again = makeIntake(config, fakeSource({}).source);
    expect(again.state).toEqual(i.state);
    expect(again.projects).toEqual(i.projects);
  });

  test("a broken or foreign file is ignored", () => {
    const config = workspace([{ query: "mine" }]);
    writeFileSync(join(config.dir, ".kmalu", "projects.json"), "{nope");
    expect(makeIntake(config, fakeSource({}).source).state).toEqual({ items: [] });
  });

  test("a failed poll keeps the old items and sets error; a good poll clears it", async () => {
    const config = workspace([{ query: "mine" }]);
    const f = fakeSource({ mine: [page] });
    const pushes: IntakeState[] = [];
    const i = makeIntake(config, f.source, { onChange: (s) => pushes.push(s) });
    await i.refresh();
    const items = i.state.items;
    f.failWith("gh api graphql failed: HTTP 502\nbad gateway");
    await i.refresh();
    expect(i.state.items).toEqual(items);
    expect(i.state.fetched).toBe("2026-12-25T10:00:00.000Z");
    expect(i.state.error).toBe("gh api graphql failed: HTTP 502 bad gateway");
    expect(pushes.at(-1)?.error).toBe(i.state.error!);
    expect(i.list()).toContain("Last poll failed: gh api graphql failed");
    f.failWith(null);
    await i.refresh();
    expect(i.state.error).toBeUndefined();
  });

  test("a refresh while a poll runs joins it", async () => {
    const config = workspace([{ query: "mine" }]);
    const f = fakeSource({ mine: [page] });
    const i = makeIntake(config, f.source);
    await Promise.all([i.refresh(), i.refresh(), i.refresh()]);
    expect(f.calls.length).toBe(1);
  });

  test("the timer polls again and stops on stop()", async () => {
    const config = workspace([{ query: "mine" }]);
    const f = fakeSource({ mine: [page] });
    const i = new Intake({ config, file: join(config.dir, ".kmalu", "projects.json"), source: f.source, exec, intervalMs: 30, onChange: () => {} });
    i.start();
    await Bun.sleep(200);
    expect(f.calls.length).toBeGreaterThan(1);
    i.stop();
    await Bun.sleep(50);
    const n = f.calls.length;
    await Bun.sleep(150);
    expect(f.calls.length).toBe(n);
    await i.refresh();
    expect(f.calls.length).toBe(n);
  });
});

describe("PR states", () => {
  const prs = [
    { repo: "acme/app", number: 12 },
    { repo: "acme/app", number: 13 },
    { repo: "acme/suite-api", number: 4 },
    { repo: "acme/gone", number: 1 },
  ];

  test("one query with an alias per PR asks only for state and mergedAt; owner and name are variables", () => {
    const { query, vars } = prStateQuery(prs);
    expect(vars).toEqual({ o0: "acme", n0: "app", o1: "acme", n1: "app", o2: "acme", n2: "suite-api", o3: "acme", n3: "gone" });
    expect(query).toContain("p0: repository(owner: $o0, name: $n0) { pullRequest(number: 12) { state mergedAt } }");
    expect(query).toContain("p3: repository(owner: $o3, name: $n3) { pullRequest(number: 1) { state mergedAt } }");
    // The PR fields are state and mergedAt, nothing else: no body, title, comments or other text.
    const fields = [...query.matchAll(/pullRequest\(number: \d+\) \{ ([^}]*) \}/g)].map((m) => m[1]!.trim());
    expect(fields).toEqual(Array(4).fill("state mergedAt"));
    expect(query).not.toMatch(/body|title|comment|description|text/i);
    expect(query.replace(/\$?[on]\d+|p\d+|pullRequest|repository|number|owner|name|state|mergedAt|String|query/g, "")).toMatch(/^[\s(){}:!,\d]*$/);
    expect(() => prStateQuery([{ repo: "nope", number: 1 }])).toThrow();
    expect(() => prStateQuery([{ repo: "a/b", number: 1.5 }])).toThrow();
  });

  test("states in order; a PR GitHub did not give is undefined; no prStates method: all undefined", async () => {
    const asked: { query: string; vars: Record<string, string> }[] = [];
    const source: IntakeSource = {
      search: async () => ({}),
      prStates: async (query, vars) => {
        asked.push({ query, vars });
        return prFixture as PrStateResponse;
      },
    };
    expect(await prStates(source, prs)).toEqual([{ state: "MERGED", mergedAt: "2026-12-24T10:00:00Z" }, { state: "CLOSED" }, { state: "OPEN" }, undefined]);
    expect(asked).toHaveLength(1);
    expect(await prStates(source, [])).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(await prStates({ search: async () => ({}) }, prs)).toEqual([undefined, undefined, undefined, undefined]);
    await expect(prStates({ search: async () => ({}), prStates: async () => ({ errors: [{ message: "bad" }] }) }, prs)).rejects.toThrow("PR state query failed: bad");
  });

  test("ghSource runs gh api graphql with the variables and keeps a partial answer", async () => {
    const cmds: string[][] = [];
    let answer = { code: 1, out: JSON.stringify(prFixture), err: "gh: Could not resolve" };
    const src = ghSource(async (cmd) => {
      cmds.push(cmd);
      return answer;
    }, "/w");
    const { query, vars } = prStateQuery(prs.slice(0, 1));
    expect((await src.prStates!(query, vars)).data?.p0?.pullRequest?.state).toBe("MERGED");
    expect(cmds[0]).toEqual(["gh", "api", "graphql", "-f", `query=${query}`, "-f", "o0=acme", "-f", "n0=app"]);
    answer = { code: 1, out: "", err: "HTTP 401: Bad credentials" };
    await expect(src.prStates!(query, vars)).rejects.toThrow("gh api graphql failed: HTTP 401: Bad credentials");
  });

  test("afterPoll runs in each poll before onChange, also without blocks; its error is logged", async () => {
    const order: string[] = [];
    const logs: string[] = [];
    const config = workspace([{ query: "mine" }]);
    const f = fakeSource({ mine: [page] });
    const i = new Intake({
      config, file: join(config.dir, ".kmalu", "projects.json"), source: f.source, exec, intervalMs: 0,
      onChange: () => order.push("change"),
      afterPoll: async () => {
        order.push("after");
        throw new Error("boom");
      },
      log: (l) => logs.push(l),
    });
    await i.refresh();
    expect(order).toEqual(["after", "change"]);
    expect(logs).toContain("kmalu intake: boom");
    const none = workspace();
    let runs = 0;
    const j = new Intake({ config: none, file: join(none.dir, ".kmalu", "projects.json"), source: f.source, exec, intervalMs: 0, onChange: () => {}, afterPoll: async () => void runs++ });
    await j.refresh();
    expect(runs).toBe(1);
  });
});
