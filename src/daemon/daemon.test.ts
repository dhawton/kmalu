import { afterEach, describe, expect, test } from "bun:test";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ClaudeBackend } from "../backend/claude";
import type { ModelSpec } from "../backend/types";
import { ORCH } from "../bus";
import type { Config } from "../config";
import { makeConfig } from "../testing/config";
import { askUserQuestion, CLI_PATH, Daemon, DaemonLockedError, defaultBackend, type DaemonOptions } from "./daemon";
import { FakeAgents, until, type Brain } from "./fake-agents";
import { FakeHerd } from "./herdr";
import { realExec, type Exec } from "./host";
import { planMain } from "./command";
import { daemonCommand } from "./launch";
import { fill, ORCHESTRATOR_QUESTIONS, ORCHESTRATOR_QUEUE, REVIEWER_PROMPT, WORKER_PROMPT } from "./prompts";
import { PROTOCOL_VERSION, type ClientMessage, type DaemonMessage } from "./protocol";
import { SOCKET_ENV, TOKEN_ENV, TOKEN_FILE_ENV } from "./relay";
import { connect } from "./server";
import type { IntakeSource } from "../intake";
import { connectPhone, pairTestPhone, TEST_ORIGIN, TEST_RP_ID, TestPhone } from "../phone/testing";

const running: Daemon[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((d) => d.stop()));
});

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}

/** A workspace with one project ("app", a git repo) and all providers. */
function workspace(extra: Record<string, unknown> = {}): Config {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kd-")));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  writeFileSync(join(dir, "AGENTS.md"), "You are the orchestrator for {owner}.\n");
  return makeConfig(
    {
      owner_name: "Alex",
      providers: ["openai", "anthropic", "openrouter", "opencode-go"],
      projects: { app: { folder: repo, worktrees: join(dir, "wt", "{id}") } },
      open_weights: { route: "opencode-go" },
      ...extra,
    },
    dir,
  );
}

/** gh is faked; git is real. */
const ghCalls: string[][] = [];
const exec: Exec = async (cmd, cwd) => {
  if (cmd[0] === "gh") {
    ghCalls.push(cmd);
    return { code: 0, out: `gh said: ${cmd.slice(1).join(" ")}`, err: "" };
  }
  return realExec(cmd, cwd);
};

async function start(config: Config, fakes: FakeAgents, herd = new FakeHerd(), more: Partial<DaemonOptions> = {}) {
  const d = new Daemon({
    config,
    backend: fakes.factory,
    herd,
    exec,
    healthAtStart: false,
    healthIntervalMs: 0,
    retryFailedMs: 0,
    retry: { tries: {}, silenceMs: 0 },
    viewCommand: (a) => ["kmalu", "view", a],
    // Hermetic: a test run inside a kmalu service must not change what restart does.
    env: {},
    platform: "linux",
    cgroup: "",
    ...more,
  });
  await d.start();
  running.push(d);
  return { d, herd };
}

/** What the orchestrator was told: its turn inputs plus what still waits in its queue. */
const toldOrch = (d: Daemon, fakes: FakeAgents) => [...fakes.inputs(ORCH), ...(d.bus.queues()[ORCH] ?? []).map((m) => m.text)].join("\n");

const askId = (input: string) => /\[ask (m-[0-9a-f]+)/.exec(input)?.[1];

describe("daemon", () => {
  test("loads role prompts from prompts_dir and falls back for each missing file", () => {
    const config = workspace({ prompts_dir: "custom/roles" });
    const d = new Daemon({ config });
    const custom = join(config.dir, "custom", "roles");
    const defaults = join(config.dir, "prompts");
    mkdirSync(defaults);
    writeFileSync(join(defaults, "worker.md"), "Default directory worker for {owner}");
    const defaultConfig = makeConfig({ owner_name: d.owner, providers: ["openai"] }, config.dir);
    expect(new Daemon({ config: defaultConfig }).systemPrompt("worker")).toBe("Default directory worker for Alex");
    expect(d.systemPrompt("worker")).toBe(fill(WORKER_PROMPT, d.owner));
    expect(d.systemPrompt("reviewer")).toBe(fill(REVIEWER_PROMPT, d.owner));

    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, "worker.md"), "Custom worker for {owner}");
    expect(d.systemPrompt("worker")).toBe("Custom worker for Alex");
    expect(d.systemPrompt("reviewer")).toBe(fill(REVIEWER_PROMPT, d.owner));

    writeFileSync(join(custom, "reviewer.md"), "Custom reviewer for {owner}");
    expect(d.systemPrompt("reviewer")).toBe("Custom reviewer for Alex");
    expect(d.systemPrompt("orchestrator")).toBe(`You are the orchestrator for Alex.\n\n${fill(ORCHESTRATOR_QUEUE, d.owner)}\n\n${fill(ORCHESTRATOR_QUESTIONS, d.owner)}`);
    // A question must hold the text that it asks about: the owner can see the question alone.
    expect(d.systemPrompt("orchestrator")).toContain("put the full text\n  in the question");
    expect(d.systemPrompt("orchestrator")).toContain("Questions to Alex");
  });

  test("uses internal prompt symlinks and falls back for links or paths outside the workspace", () => {
    const config = workspace({ prompts_dir: "linked" });
    const d = new Daemon({ config });
    const inside = join(config.dir, "inside");
    const outside = mkdtempSync(join(tmpdir(), "kd-prompts-"));
    mkdirSync(inside);
    writeFileSync(join(inside, "template.md"), "Internal prompt");
    writeFileSync(join(outside, "reviewer.md"), "External prompt");
    symlinkSync("inside", join(config.dir, "linked"));
    symlinkSync("template.md", join(inside, "worker.md"));
    symlinkSync(join(outside, "reviewer.md"), join(inside, "reviewer.md"));
    symlinkSync(outside, join(config.dir, "external"));

    expect(d.systemPrompt("worker")).toBe("Internal prompt");
    expect(d.systemPrompt("reviewer")).toBe(fill(REVIEWER_PROMPT, d.owner));
    for (const prompts_dir of ["external", outside, "inside/../external"]) {
      const invalid = new Daemon({ config: makeConfig({ providers: ["openai"], prompts_dir }, config.dir) });
      expect(invalid.systemPrompt("reviewer")).toBe(fill(REVIEWER_PROMPT, invalid.owner));
    }
  });

  test("task_start attaches named workspace files and refuses unsafe ones; workspace_read lists and reads", async () => {
    const config = workspace();
    writeFileSync(join(config.dir, "spec.md"), "the spec text\n");
    mkdirSync(join(config.dir, ".kmalu"), { recursive: true });
    writeFileSync(join(config.dir, ".kmalu", "secret.txt"), "hidden");
    const results: string[] = [];
    const orch: Brain = async (t) => {
      if (!t.input.includes("go")) return;
      results.push((await t.call("task_start", { project: "app", brief: "Do it.", id: "att-1", attach: ["spec.md"] })).text);
      results.push((await t.call("task_start", { project: "app", brief: "Do it.", id: "att-2", attach: [".kmalu/secret.txt"] })).text);
      results.push((await t.call("task_start", { project: "app", brief: "Do it.", id: "att-3", attach: ["../x"] })).text);
      results.push((await t.call("workspace_read", { path: "spec.md" })).text);
      results.push((await t.call("workspace_read", { list: true })).text);
      results.push((await t.call("workspace_read", { path: ".kmalu/secret.txt" })).text);
    };
    const fakes = new FakeAgents({ [ORCH]: orch, "*worker": async () => {} });
    const { d } = await start(config, fakes);
    d.userInput(ORCH, "go");
    await until(() => results.length === 6, "tool results");
    expect(results[0]).toContain("started att-1");
    await until(() => fakes.inputs("att-1").length > 0, "worker brief");
    expect(fakes.inputs("att-1")[0]).toContain("the spec text");
    expect(results[1]).toContain("cannot start att-2");
    expect(results[2]).toContain("cannot start att-3");
    expect(d.tasks.has("att-2")).toBe(false);
    expect(results[3]).toBe("the spec text\n");
    expect(results[4]).toContain("spec.md");
    expect(results[4]).not.toContain(".kmalu");
    expect(results[5]).toContain("not readable");
  });

  test("a waiting user input can be replaced by its id; once it ran, the text is new input", async () => {
    const config = workspace();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const orch: Brain = async (t) => {
      if (t.n === 1) await hold;
    };
    const fakes = new FakeAgents({ [ORCH]: orch, "*worker": async () => {} });
    const { d } = await start(config, fakes);
    d.userInput(ORCH, "first", "a");
    await until(() => fakes.inputs(ORCH).length === 1, "first turn");
    expect(d.runners.get(ORCH)!.replace("a", "too late")).toBe(false);
    d.userInput(ORCH, "second", "b");
    d.userInput(ORCH, "second, edited", "b", true);
    d.userInput(ORCH, "first again", "a", true);
    release();
    await until(() => fakes.inputs(ORCH).length === 2, "second turn");
    const next = fakes.inputs(ORCH)[1]!;
    expect(next).toContain("second, edited");
    expect(next).not.toContain("second\n");
    expect(next).toContain("first again");
  });

  test("orchestrator starts a worker, the worker asks, the orchestrator answers, the worker reports done", async () => {
    const config = workspace();
    const orch: Brain = async (t) => {
      if (t.input.includes("please start")) {
        const r = await t.call("task_start", { project: "app", brief: "Add a greeting.", id: "app-1" });
        t.say(r.text);
      } else if (askId(t.input)) {
        await t.call("answer", { ask_id: askId(t.input)!, text: "Use port 8080." });
      } else if (t.input.includes("(done) from app-1")) {
        t.say("noted");
      }
    };
    const worker: Brain = async (t) => {
      if (t.n !== 1) return;
      const a = await t.call("ask", { kind: "question", text: "Which port?" });
      await t.call("report", { kind: "done", text: `done with ${a.text.includes("8080") ? "8080" : "?"}` });
    };
    const fakes = new FakeAgents({ [ORCH]: orch, "*worker": worker });
    const { d, herd } = await start(config, fakes);

    d.userInput(ORCH, "please start a task");
    await until(() => fakes.inputs(ORCH).some((i) => i.includes("(done) from app-1")), "done report at the orchestrator");
    await d.runners.get(ORCH)!.whenIdle();

    // The worker: own worktree on kmalu/app-1, a pane running `kmalu view app-1`, the brief as its first input.
    const task = d.tasks.get("app-1")!;
    expect(task.branch).toBe("kmalu/app-1");
    expect(existsSync(task.worktree)).toBe(true);
    expect(git(task.worktree, "branch", "--show-current")).toBe("kmalu/app-1");
    expect(herd.opened).toEqual([{ pane: "p1", tab: "app Work", cwd: task.worktree, command: ["kmalu", "view", "app-1"] }]);
    expect(fakes.inputs("app-1")[0]).toContain("Add a greeting.");
    // The worker started on Sonnet (first of the build chain) with kmalu's tool relay as its MCP server.
    const w = fakes.last("app-1")!;
    expect(w.spec.key).toBe("sonnet");
    expect(w.starts[0]!.mcpServers[0]!.env![SOCKET_ENV]).toBe(d.socketPath);
    expect(w.starts[0]!.cwd).toBe(task.worktree);
    // The worker's sandbox may write the repo's git common dir (outside the worktree), so it can commit.
    expect(w.access).toEqual({
      writable: [realpathSync(join(task.repo, ".git"))], sandbox: "fenced", hosts: [],
      goCache: { root: join(config.dir, ".kmalu-go-cache"), instance: task.goCacheId!, controls: [d.dir] },
    });
    // The orchestrator gets no extra access.
    expect(fakes.last(ORCH)!.access).toEqual({});
    // The answer reached the worker inside its ask call.
    expect(d.runners.get("app-1")!.store.read().some((e) => e.type === "tool_result" && e.output.includes("8080"))).toBe(true);
    // The orchestrator's system prompt is the workspace prompt with the owner's name.
    expect(fakes.last(ORCH)!.starts[0]!.systemPrompt).toContain("orchestrator for Alex");
    // Every message is in the hash-chained log, and it verifies.
    const kinds = d.bus.log.read().map((e) => e.kind);
    for (const k of ["ask", "answer", "report"]) expect(kinds).toContain(k);
    expect(d.bus.log.verify().ok).toBe(true);
    expect(d.bus.openAsks()).toEqual([]);
  });

  test("an unsafe Go cache cannot send a fenced Claude task to Codex or put Claude on cooldown", async () => {
    const config = workspace();
    symlinkSync(config.dir, join(config.dir, ".kmalu-go-cache"));
    symlinkSync(join(import.meta.dir, "../backend/fixtures/cli.ts"), join(config.dir, "claude"));
    const fakes = new FakeAgents({});
    const attempts: string[] = [];
    const { d } = await start(config, fakes, new FakeHerd(), {
      backend: (spec, role, access) => {
        if (role === "worker") attempts.push(spec.key);
        if (role !== "worker" || spec.key !== "sonnet") return fakes.factory(spec, role, access);
        const backend = new ClaudeBackend({ ...spec, model: "model" }, access);
        const open = backend.start.bind(backend);
        backend.start = opts => open({ ...opts, env: {
          ...opts.env, PATH: config.dir + ":" + dirname(process.execPath), TEST_ROLE: "worker",
          TEST_WRITABLE: JSON.stringify(access?.writable ?? []),
        } });
        const send = backend.send.bind(backend);
        backend.send = () => send("ok");
        return backend;
      },
    });
    await d.host.taskStart({ project: "app", brief: "build", id: "app-1" });
    await d.runners.get("app-1")!.whenIdle();
    expect(attempts).toEqual(["sonnet"]);
    expect(d.router.activeCooldowns()).toEqual([]);
  });

  test("a model switch mid-task hands over to the next model and tells the orchestrator", async () => {
    const config = workspace();
    let sonnetTurns = 0;
    const worker: Brain = async (t) => {
      if (t.spec.key === "sonnet") {
        sonnetTurns++;
        if (sonnetTurns === 1) {
          await t.call("report", { kind: "progress", text: "step 1 done" });
          return;
        }
        t.say("half way");
        t.fail("quota");
      }
      await t.call("report", { kind: "done", text: `finished on ${t.spec.key}` });
    };
    const fakes = new FakeAgents({ "*worker": worker });
    const { d } = await start(config, fakes);
    await d.host.taskStart({ project: "app", brief: "Refactor the parser.", id: "app-2" });
    await until(() => fakes.inputs("app-2").length >= 1);
    await d.runners.get("app-2")!.whenIdle();
    d.userInput("app-2", "now do step 2");
    await until(() => d.bus.log.read().some((e) => e.kind === "report" && e.text === "finished on sol"), "report from Sol");

    const sol = fakes.last("app-2")!;
    expect(sol.spec.key).toBe("sol");
    // A new session (no resume) whose first input carries the hand-over: earlier turns from kmalu's own transcript.
    expect(sol.starts[0]!.resumeId).toBeUndefined();
    expect(sol.inputs[0]).toContain("[kmalu: this session continues earlier work on another model");
    expect(sol.inputs[0]).toContain("Refactor the parser.");
    expect(sol.inputs[0]).toContain("half way");
    const store = d.runners.get("app-2")!.store.read();
    expect(store.some((e) => e.type === "model_switch" && e.text.includes("now Sol"))).toBe(true);
    // The orchestrator was told.
    await until(() => toldOrch(d, fakes).includes("now Sol"), "orchestrator told about the switch");
  });

  test("a content refusal moves only that agent, for its current task; a follow-up after done starts on the first model again", async () => {
    const config = workspace();
    const flagged = "This content was flagged for possible cybersecurity risk.";
    let refusals = 0;
    const worker: Brain = async (t) => {
      // Sonnet refuses anything about the security validation; it is healthy for other work.
      if (t.spec.key === "sonnet" && t.input.includes("SECVAL")) {
        refusals++;
        t.fail("content_refused", flagged);
      }
      await t.call("report", { kind: "done", text: `${t.agent} done on ${t.spec.key}` });
    };
    const fakes = new FakeAgents({
      "*worker": worker,
      [ORCH]: async (t) => {
        if (t.input.includes("follow up")) await t.call("order", { to: "app-5", text: "Make these changes to the SECVAL report." });
      },
    });
    const first = await start(config, fakes);
    const done = (d: Daemon, text: string) => d.bus.log.read().filter((e) => e.kind === "report" && e.text === text).length;
    const switches = (d: Daemon) => d.runners.get("app-5")!.store.read().flatMap((e) => (e.type === "model_switch" ? [e.text] : []));

    await first.d.host.taskStart({ project: "app", brief: "Run the SECVAL security validation.", id: "app-5" });
    await until(() => done(first.d, "app-5 done on sol") === 1, "the task finished on the next model");
    expect(switches(first.d)).toEqual([`kmalu: app-5 Sonnet refused the content (${flagged}), now Sol for this task`]);
    // No global cooldown: another agent still gets Sonnet.
    expect(first.d.router.activeCooldowns()).toEqual([]);
    await first.d.host.taskStart({ project: "app", brief: "Write docs.", id: "app-6" });
    await until(() => done(first.d, "app-6 done on sonnet") === 1, "the other agent ran on Sonnet");

    // A restart keeps the refusal of the open task.
    await first.d.runners.get("app-5")!.whenIdle();
    await first.d.stop();
    running.splice(running.indexOf(first.d), 1);
    const second = await start(config, fakes);
    const sonnet = second.d.router.candidates({ chain: "build" }).find((c) => c.spec.key === "sonnet")!;
    expect(second.d.router.blocked(sonnet, "app-5")).toBe("content_refused");
    expect(second.d.router.blocked(sonnet, "app-6")).toBeUndefined();

    // The orchestrator's follow-up after the done report starts on Sonnet again, which refuses again: same fallback.
    second.d.userInput(ORCH, "follow up with app-5");
    await until(() => done(second.d, "app-5 done on sol") === 2, "the follow-up finished on the next model");
    expect(refusals).toBe(2);
    // (After a restart the first turn picks a model with no switch line; the router test checks "task done, now ...".)
    expect(switches(second.d).slice(1)).toEqual([`kmalu: app-5 Sonnet refused the content (${flagged}), now Sol for this task`]);
    expect(second.d.router.activeCooldowns()).toEqual([]);
  });

  test("a daemon restart restores an open ask, and the answer reaches the worker as a message", async () => {
    const config = workspace();
    const fakes = new FakeAgents({
      [ORCH]: async (t) => {
        if (t.input.includes("answer it")) {
          const open = /ask (m-[0-9a-f]+)/.exec(t.input)?.[1];
          await t.call("answer", { ask_id: open!, text: "Yes, go ahead." });
        }
      },
      "*worker": async (t) => {
        if (t.n === 1 && t.input.includes("[kmalu task")) {
          await t.call("ask", { kind: "question", text: "May I delete the old API?" });
          return;
        }
        if (t.input.includes("[answer to your ask")) await t.call("report", { kind: "done", text: "deleted" });
      },
    });
    const first = await start(config, fakes);
    await first.d.host.taskStart({ project: "app", brief: "Clean up.", id: "app-3" });
    await until(() => first.d.bus.state("app-3") === "waiting_ask", "worker waiting on its ask");
    const ask = first.d.bus.openAsks()[0]!;
    expect(ask.text).toBe("May I delete the old API?");
    await first.d.stop();
    running.splice(running.indexOf(first.d), 1);

    // A new daemon on the same workspace.
    const second = await start(config, fakes);
    expect(second.d.bus.openAsks().map((a) => a.id)).toEqual([ask.id]);
    expect(second.d.runners.has("app-3")).toBe(true);
    expect(second.d.tasks.get("app-3")?.branch).toBe("kmalu/app-3");
    second.d.userInput(ORCH, `answer it: ask ${ask.id}`);
    await until(() => second.d.bus.log.read().some((e) => e.kind === "report" && e.text === "deleted"), "worker done after restart");
    // The worker resumed its saved backend session (same model).
    const resumed = fakes.last("app-3")!;
    expect(resumed.starts[0]!.resumeId).toBeTruthy();
    expect(second.d.bus.log.verify().ok).toBe(true);
  });

  test("after a restart a backend that cannot resume gets a hand-over", async () => {
    const config = workspace();
    const fakes = new FakeAgents({ "*worker": async (t) => void (await t.call("report", { kind: "progress", text: `turn ${t.n}` })) });
    const first = await start(config, fakes);
    await first.d.host.taskStart({ project: "app", brief: "Write docs.", id: "app-4" });
    await until(() => fakes.inputs("app-4").length === 1);
    await first.d.runners.get("app-4")!.whenIdle();
    await first.d.stop();
    running.splice(0);
    fakes.noResume.add("app-4");
    const second = await start(config, fakes);
    second.d.userInput("app-4", "continue");
    await until(() => fakes.records.filter((r) => r.agent === "app-4").length === 2 && fakes.last("app-4")!.inputs.length === 1);
    const rec = fakes.last("app-4")!;
    expect(rec.starts[0]!.resumeId).toBeUndefined();
    expect(rec.inputs[0]).toContain("Write docs.");
    expect(rec.inputs[0]).toContain("continue");
  });

  test("a second daemon on the same workspace is refused", async () => {
    const config = workspace();
    await start(config, new FakeAgents({}));
    const again = new Daemon({ config, backend: new FakeAgents({}).factory, herd: null, healthAtStart: false, healthIntervalMs: 0 });
    expect(again.start()).rejects.toBeInstanceOf(DaemonLockedError);
  });

  describe("restart", () => {
    /** Fake launcher: records the replacement command instead of starting a process. */
    const launcher = () => {
      const launched: { cmd: string[]; dir: string }[] = [];
      return { launched, launch: (cmd: string[], dir: string) => void launched.push({ cmd, dir }) };
    };

    test("automatic restart waits for active and queued inputs, then restores the session without granting manual approval", async () => {
      const config = workspace({ daemon: { auto_update: true } });
      const hold = Promise.withResolvers<void>();
      const fake = launcher();
      const fakes = new FakeAgents({ [ORCH]: async () => hold.promise });
      const { d } = await start(config, fakes, new FakeHerd(), { launch: fake.launch });
      expect(d.idleForUpdate()).toBe(true);
      d.userInput(ORCH, "one");
      try {
        await until(() => fakes.inputs(ORCH).length === 1, "first turn");
        expect(d.restartForUpdate(false)).toBe(false);
        d.userInput(ORCH, "two");
        expect(d.restartForUpdate(false)).toBe(false);
        expect(fake.launched).toHaveLength(0);
      } finally {
        hold.resolve();
      }
      await d.runners.get(ORCH)!.whenIdle();
      expect(fakes.inputs(ORCH)).toEqual(["one", "two"]);
      await expect(d.host.restartDaemon()).rejects.toThrow('has not said "restart"');
      expect(d.restartForUpdate(false)).toBe(true);
      expect(d.exitCode).toBe(0);
      expect(d.restartForUpdate(false)).toBe(false);
      await d.stopped;
      expect(fake.launched).toEqual([{ cmd: daemonCommand(config.dir, true), dir: config.dir }]);
      const { d: replacement } = await start(config, fakes);
      expect(replacement.runners.get(ORCH)!.session).toBeDefined();
    });

    test("unanswered asks block automatic restart only while the worker still exists, including after a restart", async () => {
      const config = workspace({ daemon: { auto_update: true } });
      const fakes = new FakeAgents({ [ORCH]: async () => {}, "*worker": async () => {} });
      const { d } = await start(config, fakes);
      await d.host.taskStart({ project: "app", brief: "Example", id: "app-1" });
      await d.runners.get("app-1")!.whenIdle();
      d.bus.post({ type: "ask", from: "app-1", to: ORCH, kind: "question", text: "Which name?", nonblocking: true });
      await d.runners.get(ORCH)!.whenIdle();
      expect(d.idleForUpdate()).toBe(false);
      await d.host.taskClose({ id: "app-1" });
      await d.runners.get(ORCH)!.whenIdle();
      expect(d.idleForUpdate()).toBe(true);
      await d.stop();
      const next = await start(config, fakes);
      expect(next.d.bus.openAsks()).toHaveLength(1);
      expect(next.d.idleForUpdate()).toBe(true);
      await next.d.host.taskStart({ project: "app", brief: "Another task", id: "app-1" });
      await next.d.runners.get("app-1")!.whenIdle();
      await next.d.runners.get(ORCH)!.whenIdle();
      expect(next.d.idleForUpdate()).toBe(true);
    });

    test("automatic restart defaults off and a failed launch keeps serving", async () => {
      const fail = () => { throw new Error("launch failed"); };
      const { d } = await start(workspace(), new FakeAgents({}), new FakeHerd(), { launch: fail });
      expect(d.config.workspace.daemon.auto_update).toBe(false);
      expect(d.restartForUpdate(false)).toBe(false);
      d.config.workspace.daemon.auto_update = true;
      expect(() => d.restartForUpdate(false)).toThrow("launch failed");
      expect(d.idleForUpdate()).toBe(true);
      expect(d.updateController.signal.aborted).toBe(false);
      expect(d.restartForUpdate(true)).toBe(true);
      await d.stopped;
      expect(d.exitCode).toBe(75);
    });

    test("the daemon saves, stops its agents, releases the lock, and a replacement restores asks and tasks", async () => {
      const config = workspace();
      const fakes = new FakeAgents({
        [ORCH]: async () => {},
        "*worker": async (t) => {
          if (t.n === 1 && t.input.includes("[kmalu task")) await t.call("ask", { kind: "question", text: "May I delete the old API?" });
        },
      });
      const fake = launcher();
      const first = await start(config, fakes, new FakeHerd(), { launch: fake.launch });
      await first.d.host.taskStart({ project: "app", brief: "Clean up.", id: "app-3" });
      await until(() => first.d.bus.state("app-3") === "waiting_ask", "worker waiting on its ask");
      const ask = first.d.bus.openAsks()[0]!;

      first.d.userInput(ORCH, "please restart the daemon");
      expect(await first.d.host.restartApproved()).toBe(true);
      expect(await first.d.host.restartDaemon()).toContain("restarting");
      // The replacement is the installed kmalu in wait mode, launched before the old daemon is gone.
      expect(fake.launched).toEqual([{ cmd: daemonCommand(config.dir, true), dir: config.dir }]);
      expect(fake.launched[0]!.cmd).toContain("--wait-for-lock");
      expect(first.d.restartApproved).toBe(false);
      await first.d.stopped;
      running.splice(running.indexOf(first.d), 1);
      expect(existsSync(first.d.socketPath)).toBe(false);

      const second = await start(config, fakes);
      expect(second.d.bus.openAsks().map((a) => a.id)).toEqual([ask.id]);
      expect(second.d.runners.has("app-3")).toBe(true);
      expect(second.d.tasks.get("app-3")?.branch).toBe("kmalu/app-3");
    });

    test("a restart with nothing open brings the orchestrator back", async () => {
      const config = workspace();
      const fakes = new FakeAgents({});
      const first = await start(config, fakes, new FakeHerd(), { launch: launcher().launch });
      first.d.restart();
      await first.d.stopped;
      running.splice(running.indexOf(first.d), 1);
      const second = await start(config, fakes);
      expect(second.d.runners.has(ORCH)).toBe(true);
      expect(second.d.bus.openAsks()).toEqual([]);
    });

    test("the orchestrator's restart_daemon needs the user's word: refused first and for negations, allowed after 'restart'", async () => {
      const config = workspace();
      const results: string[] = [];
      const fakes = new FakeAgents({
        [ORCH]: async (t) => {
          if (/fire|restart/i.test(t.input)) results.push((await t.call("restart_daemon")).text);
        },
      });
      const fake = launcher();
      const { d } = await start(config, fakes, new FakeHerd(), { launch: fake.launch });
      const idle = () => d.runners.get(ORCH)!.whenIdle();
      d.userInput(ORCH, "fire");
      await until(() => results.length === 1, "first call");
      await idle();
      expect(results[0]).toContain('has not said "restart"');
      expect(fake.launched).toHaveLength(0);
      // Negations and other uses of the word do not count.
      for (const [i, text] of ["don't restart the daemon", "why did it restart?", "restart the worker"].entries()) {
        d.userInput(ORCH, text);
        await until(() => results.length === i + 2, text);
        await idle();
        expect(results[i + 1]).toContain('has not said "restart"');
      }
      // The user said restart, but the next message does not: the approval is gone again.
      d.userInput(ORCH, "restart");
      await until(() => results.length === 5, "approved call");
      expect(fake.launched).toHaveLength(1);
      await d.stopped;
      running.splice(running.indexOf(d), 1);
      expect(results[4]).toContain("restarting");
    });

    test("an inherited INVOCATION_ID does not stop a restart of a daemon that is not run by kmalu service", async () => {
      const config = workspace();
      const fake = launcher();
      const { d } = await start(config, new FakeAgents({}), new FakeHerd(), { launch: fake.launch, env: { INVOCATION_ID: "x" }, platform: "linux", cgroup: "0::/system.slice/ci.service\n" });
      d.restart();
      expect(fake.launched).toHaveLength(1);
      await d.stopped;
      running.splice(running.indexOf(d), 1);
    });

    test("under a service manager restart refuses with the service command and starts nothing", async () => {
      const config = workspace();
      const fake = launcher();
      const { d } = await start(config, new FakeAgents({}), new FakeHerd(), { launch: fake.launch, platform: "linux", cgroup: `0::/user.slice/user@1000.service/app.slice/kmalu.${config.workspace.name}.service\n` });
      expect(() => d.restart()).toThrow(`systemctl --user restart kmalu.${config.workspace.name}.service`);
      expect(fake.launched).toHaveLength(0);
      await Bun.sleep(120);
      expect(existsSync(d.socketPath)).toBe(true);
    });

    test("without the user's word the host refuses and launches nothing", async () => {
      const config = workspace();
      const fake = launcher();
      const { d } = await start(config, new FakeAgents({}), new FakeHerd(), { launch: fake.launch });
      expect(d.restartApproved).toBe(false);
      await expect(d.host.restartDaemon()).rejects.toThrow('has not said "restart"');
      expect(fake.launched).toHaveLength(0);
    });

    test("a replacement that cannot launch leaves the daemon running and reports why", async () => {
      const config = workspace();
      const { d } = await start(config, new FakeAgents({}), new FakeHerd(), {
        launch: () => {
          throw new Error("the installed kmalu is missing at /x/kmalu");
        },
      });
      expect(() => d.restart()).toThrow("the installed kmalu is missing");
      await Bun.sleep(120);
      expect(existsSync(d.socketPath)).toBe(true);

      const cli = await connect(d.socketPath);
      cli.send({ type: "hello", v: PROTOCOL_VERSION, client: "cli" });
      await cli.wait((m) => m.type === "welcome");
      cli.send({ type: "restart" });
      expect(await cli.wait((m) => m.type === "error")).toMatchObject({ re: "restart", message: expect.stringContaining("missing") });
      cli.close();
    });

    test("kmalu restart over the socket: ok, then the old daemon stops; views may not restart", async () => {
      const config = workspace();
      const fake = launcher();
      const { d } = await start(config, new FakeAgents({}), new FakeHerd(), { launch: fake.launch });
      const view = await connect(d.socketPath);
      view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
      await view.wait((m) => m.type === "welcome");
      view.send({ type: "restart" });
      expect(await view.wait((m) => m.type === "error")).toMatchObject({ re: "restart" });
      expect(fake.launched).toHaveLength(0);
      view.close();

      const cli = await connect(d.socketPath);
      cli.send({ type: "hello", v: PROTOCOL_VERSION, client: "cli" });
      await cli.wait((m) => m.type === "welcome");
      cli.send({ type: "restart" });
      expect(await cli.wait((m) => m.type === "ok")).toMatchObject({ re: "restart" });
      await d.stopped;
      running.splice(running.indexOf(d), 1);
      expect(fake.launched).toHaveLength(1);
      // A second restart request while one runs is refused, not doubled.
      expect(() => d.restart()).toThrow("already stopping");
    });
  });

  test("socket: mode 0600, a view follows an agent and types to it; a bad token is refused", async () => {
    const config = workspace();
    const fakes = new FakeAgents({ [ORCH]: async (t) => t.say(`you said: ${t.input}`) });
    const { d } = await start(config, fakes);
    expect(statSync(d.socketPath).mode & 0o777).toBe(0o600);

    const view = await connect(d.socketPath);
    const got: DaemonMessage[] = [];
    view.on((m) => got.push(m));
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    const welcome = await view.wait((m) => m.type === "welcome");
    expect(welcome).toMatchObject({ type: "welcome", owner: "Alex", profile: "test" });
    view.send({ type: "subscribe", agent: "orchestrator" });
    await view.wait((m) => m.type === "history");
    view.send({ type: "input", agent: "orchestrator", text: "hello" });
    await view.wait((m) => m.type === "event" && m.event.type === "turn_end");
    const events = got.filter((m) => m.type === "event").map((m) => (m.type === "event" ? m.event.type : ""));
    expect(events).toContain("turn_start");
    expect(got.some((m) => m.type === "event" && m.event.type === "text" && m.event.text === "you said: hello")).toBe(true);
    view.send({ type: "status" });
    const st = await view.wait((m) => m.type === "status");
    if (st.type !== "status") throw new Error();
    expect(st.agents.find((a) => a.id === ORCH)).toMatchObject({ role: "orchestrator", model: { key: "sol" } });
    expect(st.agents.find((a) => a.id === ORCH)?.lastActivity).toBeTruthy();
    expect(Array.isArray(st.cooldowns)).toBe(true);
    // A view may not call tools.
    view.send({ type: "tool_call", id: "x", name: "order", arguments: {} });
    expect(await view.wait((m) => m.type === "error")).toMatchObject({ re: "tool_call" });
    view.close();

    const bad = await connect(d.socketPath);
    bad.send({ type: "hello", v: PROTOCOL_VERSION, client: "tools", token: "nope" });
    expect(await bad.wait((m) => m.type === "error")).toMatchObject({ message: "unknown token" });
    await bad.closed;
  });

  test("the user answers an ask_user from a view; the reply goes to the orchestrator; lgtm needs the user's words", async () => {
    const config = workspace();
    const fakes = new FakeAgents({
      [ORCH]: async (t) => {
        if (t.input.includes("ask me")) await t.call("ask_user", { question: "Ship it?", options: ["yes", "no"] });
        if (t.input.includes("approve 7")) t.say((await t.call("lgtm", { pr: 7 })).text);
      },
    });
    const { d } = await start(config, fakes);
    d.userInput(ORCH, "ask me");
    await until(() => d.questions().length === 1);
    const q = d.questions()[0]!;
    expect(q).toMatchObject({ text: "Ship it?", options: ["yes", "no"] });
    await d.runners.get(ORCH)!.whenIdle();
    d.userReply(q.id, "yes");
    await until(() => fakes.inputs(ORCH).some((i) => i.includes("reply") && i.includes("yes")));
    expect(d.questions()).toEqual([]);

    d.userInput(ORCH, "approve 7");
    await until(() => fakes.inputs(ORCH).length >= 3);
    await d.runners.get(ORCH)!.whenIdle();
    expect(ghCalls.some((c) => c.includes("/lgtm"))).toBe(false);
    d.userInput(ORCH, "lgtm 7, approve 7");
    await until(() => ghCalls.some((c) => c.join(" ") === "gh pr comment 7 --body /lgtm"), "lgtm comment");
  });

  test("a CLI permission prompt shows as a yes/no question and the answer goes back to the tool, not the bus", async () => {
    const config = workspace();
    const answers: { allow: boolean; message?: string }[] = [];
    const fakes = new FakeAgents({
      [ORCH]: async (t) => {
        if (t.input.includes("send")) answers.push(await t.permission("mail_reply", { body: "hi" }, "Your organization requires approval for this tool"));
      },
    });
    const { d } = await start(config, fakes);
    d.userInput(ORCH, "send it");
    await until(() => d.questions().length === 1);
    const q = d.questions()[0]!;
    expect(q.options).toEqual(["yes", "no"]);
    expect(q).toMatchObject({ kind: "approval", agent: ORCH, from: ORCH, tool: "mail_reply" });
    expect(q.input).toContain('"body": "hi"');
    expect(q.text).toContain('run "mail_reply"');
    expect(q.text).toContain("Your organization requires approval for this tool");
    expect(q.text).toContain('"body": "hi"');
    d.userReply(q.id, "yes");
    await until(() => answers.length === 1);
    expect(answers[0]).toEqual({ allow: true });
    expect(d.questions()).toEqual([]);

    d.userInput(ORCH, "send again");
    await until(() => d.questions().length === 1);
    d.userReply(d.questions()[0]!.id, "no");
    await until(() => answers.length === 2);
    expect(answers[1]).toEqual({ allow: false, message: "The user said no." });

    // A no may carry a reason for the agent.
    d.userInput(ORCH, "send a third time");
    await until(() => d.questions().length === 1);
    d.userReply(d.questions()[0]!.id, "no: wait for the review");
    await until(() => answers.length === 3);
    expect(answers[2]).toEqual({ allow: false, message: "The user said no: wait for the review" });
    await d.runners.get(ORCH)!.whenIdle();
    // The answers went to the waiting tool calls; the orchestrator got no reply message.
    expect(fakes.inputs(ORCH).some((i) => i.includes("reply"))).toBe(false);

    // An interrupted turn closes its open prompt with a no.
    d.userInput(ORCH, "send once more");
    await until(() => d.questions().length === 1);
    await d.runners.get(ORCH)!.interrupt();
    await until(() => d.questions().length === 0);
    expect(answers.at(-1)?.allow ?? false).toBe(false);
  });

  test("Claude's AskUserQuestion shows as real questions and the picks go back in the tool input", async () => {
    const config = workspace();
    const answers: { allow: boolean; input?: unknown }[] = [];
    const input = { questions: [
      { question: "Close #7?", header: "#7", options: [{ label: "Keep open", description: "A worker finishes it." }, { label: "Close" }], multiSelect: false },
      { question: "Which repos?", options: [{ label: "a" }, { label: "b" }, { label: "c" }], multiSelect: true },
    ] };
    const fakes = new FakeAgents({ [ORCH]: async (t) => void answers.push(await t.permission("AskUserQuestion", input)) });
    const { d } = await start(config, fakes);
    d.userInput(ORCH, "ask");
    await until(() => d.questions().length === 2);
    const [q1, q2] = d.questions();
    expect(q1).toMatchObject({ text: "#7: Close #7?", options: ["Keep open: A worker finishes it.", "Close"] });
    // Claude's question tool stays a normal question.
    expect(q1!.kind).toBeUndefined();
    expect(q2!.options).toEqual(["a", "b", "c"]);
    d.userReply(q1!.id, "Keep open: A worker finishes it.");
    expect(answers).toEqual([]);
    d.userReply(q2!.id, "1, c");
    await until(() => answers.length === 1);
    expect(answers[0]).toEqual({ allow: true, input: { ...input, answers: { "Close #7?": "Keep open", "Which repos?": "a, c" } } });
    expect(d.questions()).toEqual([]);
  });

  test("AskUserQuestion: an option's preview shows in the question text", () => {
    const body = "Title: Add the inventory endpoint\n\nBody:\n- one\n- two";
    const asked = askUserQuestion("AskUserQuestion", { questions: [{
      question: "Approve this text?",
      options: [{ label: "Approve, ship", description: "Exact title and body below.", preview: body }, { label: "Change the text", preview: "  " }],
    }] })!;
    const q = asked.questions[0]!;
    expect(q.text).toBe(`Approve this text?\n\n1) Approve, ship:\n${body}`);
    // The options and the picks stay as they were.
    expect(q.shown).toEqual(["Approve, ship: Exact title and body below.", "Change the text"]);
    expect(q.pick("1")).toBe("Approve, ship");
    const long = askUserQuestion("AskUserQuestion", { questions: [{ question: "Q?", options: [{ label: "A", preview: "x".repeat(9000) }] }] })!;
    expect(long.questions[0]!.text).toBe(`Q?\n\n1) A:\n${"x".repeat(8000)}…`);
  });

  test("[workers] sandbox and hosts reach every worker backend", async () => {
    const config = workspace({ workers: { sandbox: "off", hosts: ["registry.example.com"], go: false } });
    const fakes = new FakeAgents({ "*worker": async (t) => void (await t.call("report", { kind: "progress", text: "x" })) });
    const { d } = await start(config, fakes);
    await d.host.taskStart({ project: "app", brief: "x", id: "app-11" });
    await until(() => !!fakes.last("app-11"));
    expect(fakes.last("app-11")!.access).toMatchObject({ sandbox: "off", hosts: ["registry.example.com"] });
    expect(fakes.last("app-11")!.access.goCache).toBeUndefined();
  });

  test("git_fetch and ship: the daemon fetches, pushes the task's own branch and opens its PR", async () => {
    const config = workspace();
    const repo = config.workspace.projects.app!.folder;
    const origin = join(config.dir, "origin.git");
    git(config.dir, "init", "-q", "--bare", "-b", "main", origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "-u", "origin", "main");
    git(repo, "remote", "set-head", "origin", "main");
    const calls: string[][] = [];
    let openPr = "";
    const shipExec: Exec = async (cmd, cwd) => {
      if (cmd[0] !== "gh") return realExec(cmd, cwd);
      calls.push(cmd);
      if (cmd[2] === "view") return { code: 0, out: openPr, err: "" };
      return { code: 0, out: "https://github.example/acme/app/pull/5\n", err: "" };
    };
    const { d } = await start(config, new FakeAgents({}), new FakeHerd(), { exec: shipExec });
    await d.host.taskStart({ project: "app", brief: "x", id: "app-20" });
    const wt = d.tasks.get("app-20")!.worktree;

    expect(await d.host.ship({ caller: "nobody", title: "t", body: "b" })).toContain("has no task");
    expect(await d.host.ship({ caller: "app-20", title: "t", body: "b" })).toContain("nothing to ship");
    writeFileSync(join(wt, "a.txt"), "a\n");
    expect(await d.host.ship({ caller: "app-20", title: "t", body: "b" })).toContain("commit first");
    git(wt, "add", ".");
    git(wt, "commit", "-q", "-m", "Add a");
    expect(await d.host.ship({ caller: "app-20", title: "Add a", body: "Why." })).toBe("pushed kmalu/app-20; opened https://github.example/acme/app/pull/5");
    // The PR is kept with the task, for its queue item.
    expect(d.tasks.get("app-20")!.pr).toEqual({ repo: "acme/app", number: 5, url: "https://github.example/acme/app/pull/5" });
    expect(d.workers.open("app-20")!.pr?.number).toBe(5);
    expect(git(origin, "rev-parse", "refs/heads/kmalu/app-20")).toBe(git(wt, "rev-parse", "HEAD"));
    expect(calls.at(-1)).toEqual(["gh", "pr", "create", "--base", "main", "--head", "kmalu/app-20", "--title", "Add a", "--body", "Why."]);

    // A rewritten branch needs rebased: true (force-with-lease). The open PR is not made again: its title and body
    // are replaced, so the PR says what the branch does now.
    git(wt, "commit", "-q", "--amend", "-m", "Add a (amended)");
    const url = "https://github.example/acme/app/pull/5";
    openPr = `${url} true`;
    expect(await d.host.ship({ caller: "app-20", title: "t", body: "b" })).toContain("rebased: true");
    expect(await d.host.ship({ caller: "app-20", title: "All of a", body: "New scope.", rebased: true })).toBe(
      `pushed kmalu/app-20; PR already open: ${url}; updated its title and body; it is still a draft (ship with ready: true when it is ready)`,
    );
    expect(calls.at(-1)).toEqual(["gh", "pr", "edit", url, "--title", "All of a", "--body", "New scope."]);
    expect(git(origin, "rev-parse", "refs/heads/kmalu/app-20")).toBe(git(wt, "rev-parse", "HEAD"));
    expect(calls.filter((c) => c[2] === "create")).toHaveLength(1);

    // ready: true takes the draft out of draft; a PR that is not a draft is left alone.
    expect(await d.host.ship({ caller: "app-20", title: "All of a", body: "New scope.", ready: true })).toBe(
      `pushed kmalu/app-20; PR already open: ${url}; updated its title and body; marked it ready for review`,
    );
    expect(calls.at(-1)).toEqual(["gh", "pr", "ready", url]);
    openPr = `${url} false`;
    expect(await d.host.ship({ caller: "app-20", title: "t", body: "b", ready: true })).toBe(`pushed kmalu/app-20; PR already open: ${url}; updated its title and body`);
    expect(calls.filter((c) => c[2] === "ready")).toHaveLength(1);

    expect(await d.host.gitFetch({ caller: "app-20" })).toContain("fetched origin");
    expect(await d.host.gitFetch({ caller: "nobody" })).toContain("has no task");
  });

  test("lgtm follows the project's rule: comment (default), merge (squash) or off", async () => {
    const base = workspace();
    const app = base.workspace.projects.app!;
    const config = workspace({
      projects: {
        app: { folder: app.folder, worktrees: app.worktrees },
        lib: { folder: app.folder, lgtm: "merge" },
        docs: { folder: app.folder, lgtm: "off" },
      },
    });
    const { d } = await start(config, new FakeAgents({}));
    ghCalls.length = 0;
    expect(await d.host.lgtm({ pr: 1, project: "app" })).toContain("commented /lgtm on PR 1");
    expect(await d.host.lgtm({ pr: 2, project: "lib", repo: "acme/lib" })).toContain("squash-merged PR 2");
    expect(await d.host.lgtm({ pr: 3, project: "docs" })).toContain("lgtm is off for project docs");
    expect(await d.host.lgtm({ pr: 4 })).toContain("give project");
    expect(ghCalls.map((c) => c.join(" "))).toEqual([
      "gh pr view 1 --json isDraft --jq .isDraft",
      "gh pr comment 1 --body /lgtm",
      "gh pr view 2 --json isDraft --jq .isDraft --repo acme/lib",
      "gh pr merge 2 --squash --repo acme/lib",
    ]);
  });

  test("lgtm on a draft PR marks it ready first: a draft never merges", async () => {
    const calls: string[] = [];
    let readyFails = false;
    const draftExec: Exec = async (cmd, cwd) => {
      if (cmd[0] !== "gh") return realExec(cmd, cwd);
      calls.push(cmd.join(" "));
      if (cmd[2] === "view") return { code: 0, out: "true\n", err: "" };
      if (cmd[2] === "ready" && readyFails) return { code: 1, out: "", err: "no permission" };
      return { code: 0, out: "", err: "" };
    };
    const { d } = await start(workspace(), new FakeAgents({}), new FakeHerd(), { exec: draftExec });
    expect(await d.host.lgtm({ pr: 8, project: "app" })).toBe("marked the draft ready, then commented /lgtm on PR 8");
    expect(calls).toEqual(["gh pr view 8 --json isDraft --jq .isDraft", "gh pr ready 8", "gh pr comment 8 --body /lgtm"]);
    readyFails = true;
    calls.length = 0;
    expect(await d.host.lgtm({ pr: 9, project: "app" })).toContain("is a draft and gh pr ready failed: no permission");
    expect(calls.some((c) => c.includes("/lgtm"))).toBe(false);
  });

  test("review_run pins the commit, hands reviewers the orchestrator's later orders, and flags commits made during the review", async () => {
    const config = workspace();
    let wt = "";
    const fakes = new FakeAgents({
      "*worker": async (t) => {
        if (t.input.includes("[review ")) await t.call("report", { kind: "done", text: "review back" });
      },
      "*reviewer": async (t) => {
        // The worker keeps going while the review runs: one new commit lands before the last report.
        if (t.spec.key === "opus") {
          writeFileSync(join(wt, "later.txt"), "later\n");
          git(wt, "add", ".");
          git(wt, "commit", "-q", "-m", "Later work");
        }
        await t.call("report", { kind: "done", text: JSON.stringify({ verdict: "approve", summary: `${t.spec.key} ok`, findings: [] }) });
      },
    });
    const repo = config.workspace.projects.app!.folder;
    const origin = join(config.dir, "origin.git");
    git(config.dir, "init", "-q", "--bare", "-b", "main", origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "-u", "origin", "main");
    git(repo, "remote", "set-head", "origin", "main");
    const { d } = await start(config, fakes);
    await d.host.taskStart({ project: "app", brief: "Add two exact routes.", id: "app-30" });
    wt = d.tasks.get("app-30")!.worktree;
    writeFileSync(join(wt, "routes.txt"), "all\n");
    git(wt, "add", ".");
    git(wt, "commit", "-q", "-m", "Route all paths");
    const sha = git(wt, "rev-parse", "HEAD");
    const at = new Date().toISOString();
    d.bus.log.append({ at, kind: "order", from: ORCH, to: "app-30", text: "Owner changed it: send every path to the app, no allowlist." });
    d.bus.log.append({ at, kind: "order", from: ORCH, to: "app-other", text: "not for this task" });

    await d.host.reviewRun({ caller: "app-30", role: "worker" });
    await until(() => d.bus.log.read().some((e) => e.kind === "report" && e.text === "review back"), "worker got the review", 8000);
    const request = fakes.records.find((r) => r.agent.startsWith("rv-app-30"))!.inputs[0]!;
    expect(request).toContain(`Review commit ${sha}.`);
    // The diff itself is in the request: reviewers may have no git.
    expect(request).toContain("## The change (");
    expect(request).toContain("routes.txt | 1 +");
    expect(request).toContain("~~~~~~diff\n");
    expect(request).toContain("+all");
    expect(request).toContain(`..${sha}`);
    expect(request).toContain("## Later instructions from the orchestrator");
    expect(request).toContain("send every path to the app, no allowlist.");
    expect(request).not.toContain("not for this task");
    expect(request.indexOf("Add two exact routes.")).toBeLessThan(request.indexOf("send every path"));
    const summary = fakes.inputs("app-30").find((i) => i.includes("[review "))!;
    expect(summary).toContain(`this review read commit ${sha.slice(0, 8)}`);
    expect(summary).toContain("the newer commits were not reviewed");
  });

  test("review_run of a PR puts the PR text and diff from gh in the request", async () => {
    const calls: string[] = [];
    let fail = false;
    const prExec: Exec = async (cmd, cwd) => {
      if (cmd[0] !== "gh") return realExec(cmd, cwd);
      calls.push(cmd.slice(0, 4).join(" ") + (cmd.includes("--repo") ? ` --repo ${cmd.at(-1)}` : ""));
      if (fail) return { code: 1, out: "", err: "not found" };
      if (cmd[2] === "view") return { code: 0, out: "Fix it\nfix -> main at abc\n\nWhy.", err: "" };
      return { code: 0, out: "diff --git a/x b/x\n+new line\n", err: "" };
    };
    const fakes = new FakeAgents({
      "*reviewer": async (t) => { await t.call("report", { kind: "done", text: JSON.stringify({ verdict: "approve", summary: "ok", findings: [] }) }); },
    });
    const { d } = await start(workspace(), fakes, new FakeHerd(), { exec: prExec });
    expect(await d.host.reviewRun({ caller: ORCH, role: "orchestrator", pr: 12, repo: "acme/app" })).toContain("started");
    await until(() => d.host.snapshot().length === 0, "review done", 8000);
    const request = fakes.records.find((r) => r.agent.startsWith("rv-pr-12"))!.inputs[0]!;
    expect(request).toContain("Review pull request #12 in acme/app.");
    expect(request).toContain("Fix it\nfix -> main at abc");
    expect(request).toContain("+new line");
    expect(calls).toEqual(["gh pr view 12 --repo acme/app", "gh pr diff 12 --repo acme/app"]);

    fail = true;
    await d.host.reviewRun({ caller: ORCH, role: "orchestrator", pr: 13 });
    await until(() => d.host.snapshot().length === 0, "second review done", 8000);
    expect(fakes.records.find((r) => r.agent.startsWith("rv-pr-13"))!.inputs[0]!).toContain("kmalu could not read PR #13 with gh: not found");
  });

  test("review_run: the review models run as reviewers in the reviewer tab; one summary goes back to the worker", async () => {
    const config = workspace();
    const fakes = new FakeAgents({
      "*worker": async (t) => {
        if (t.n === 1) {
          await t.call("review_run", { notes: "check the parser" });
          await t.call("report", { kind: "progress", text: "waiting for review" });
        } else if (t.input.includes("[review ")) await t.call("report", { kind: "done", text: "review back" });
      },
      "*reviewer": async (t) => {
        const verdict = t.spec.key === "haiku" ? "changes" : "approve";
        const findings = verdict === "changes" ? [{ severity: "major", file: "src/a.ts", line: 3, title: "off by one" }] : [];
        await t.call("report", { kind: "done", text: JSON.stringify({ verdict, summary: `${t.spec.key} view`, findings }) });
      },
    });
    const { d, herd } = await start(config, fakes);
    await d.host.taskStart({ project: "app", brief: "Fix the parser.", id: "app-5" });
    await until(() => d.bus.log.read().some((e) => e.kind === "report" && e.text === "review back"), "worker got the review", 8000);
    const notes = fakes.inputs("app-5").find((i) => i.includes("[review "))!;
    expect(notes).toContain("3/4 approved");
    expect(notes).toContain("off by one");
    expect(notes).toContain("Haiku: CHANGES REQUESTED");
    const reviewers = fakes.records.filter((r) => r.agent.startsWith("rv-app-5"));
    expect(reviewers.map((r) => r.spec.key).sort()).toEqual(["astra", "haiku", "opus", "sonnet"]);
    expect(reviewers.every((r) => r.starts[0]!.role === "reviewer" && r.inputs[0]!.includes("check the parser"))).toBe(true);
    // Reviewer panes were opened in the reviewer tab and closed; reviewer agents are gone.
    expect(herd.opened.filter((p) => p.tab === "app Reviewer")).toHaveLength(4);
    expect(herd.open.filter((p) => p.tab === "app Reviewer")).toHaveLength(0);
    expect([...d.runners.keys()].some((k) => k.startsWith("rv-"))).toBe(false);
  });

  test("a restart resumes an open review once, keeps finished reports, and reports through the usual summary", async () => {
    const config = workspace();
    let hold = true;
    const fakes = new FakeAgents({
      "*worker": async (t) => {
        if (t.input.includes("[kmalu task")) {
          await t.call("review_run", { notes: "check the change" });
          await t.call("report", { kind: "progress", text: "waiting" });
        } else if (t.input.includes("[review ")) {
          await t.call("report", { kind: "done", text: "restored review received" });
        }
      },
      "*reviewer": async (t) => {
        if (hold && t.spec.key !== "opus") return;
        await t.call("report", { kind: "done", text: JSON.stringify({ verdict: "approve", summary: `${t.spec.key} ok`, findings: [] }) });
      },
    });
    const first = await start(config, fakes);
    await first.d.host.taskStart({ project: "app", brief: "Fix it.", id: "app-9" });
    await until(() => first.d.host.snapshot().some((r) => Object.values(r.reviewers).some((x) => x.result)), "one reviewer reported");
    expect(first.d.idleForUpdate()).toBe(false);
    const open = first.d.host.snapshot()[0]!;
    const unfinished = Object.entries(open.reviewers).filter(([, reviewer]) => !reviewer.result).map(([id]) => id);
    expect(unfinished).toHaveLength(3);
    await until(() => unfinished.every((id) => fakes.inputs(id).length > 0), "unfinished reviewers started");
    await first.d.stop();
    running.splice(running.indexOf(first.d), 1);

    hold = false;
    const second = await start(config, fakes);
    second.d.host.restoreReviews([open]);
    expect(second.d.host.snapshot().map((r) => r.id)).toEqual([open.id]);
    await until(() => second.d.bus.log.read().some((e) => e.kind === "report" && e.text === "restored review received"), "worker received the restored review", 8000);
    expect(fakes.inputs("app-9").find((i) => i.includes(`[review ${open.id}`))).toContain("4/4 approved");
    expect(second.d.host.snapshot()).toHaveLength(0);
    expect([...second.d.runners.keys()].some((k) => k.startsWith("rv-"))).toBe(false);
    expect(fakes.records.filter((r) => r.agent.endsWith("-opus")).flatMap((r) => r.inputs)).toHaveLength(1);
    for (const id of unfinished) expect(fakes.last(id)?.starts[0]?.resumeId).toBeDefined();
    await second.d.stop();

    const third = await start(config, fakes);
    expect(third.d.host.snapshot()).toHaveLength(0);
    expect([...third.d.runners.keys()].some((k) => k.startsWith("rv-"))).toBe(false);
    expect(third.d.bus.log.read().filter((e) => e.to === "app-9" && e.text.includes("4/4 approved"))).toHaveLength(1);
  });

  /** Sends one request as a view and gives the answer. */
  async function ask(d: Daemon, m: ClientMessage): Promise<DaemonMessage> {
    const c = await connect(d.socketPath);
    c.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await c.wait((x) => x.type === "welcome");
    c.send(m);
    const r = await c.wait((x) => x.type === m.type || x.type === "error");
    c.close();
    return r;
  }
  const workers = async (d: Daemon) => ((await ask(d, { type: "workers" })) as Extract<DaemonMessage, { type: "workers" }>).workers;

  test("worker history: a run from start to close, the same id again, and its chat log after the close", async () => {
    const config = workspace();
    const hold = Promise.withResolvers<void>();
    const fakes = new FakeAgents({
      "*worker": async (t) => {
        t.usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 1, costUsd: 0.25 };
        await t.call("report", { kind: "done", text: "finished" });
        await hold.promise;
      },
    });
    const { d } = await start(config, fakes);
    const item = d.queue.add({ project: "app", title: "One" }, "user");
    await d.host.taskStart({ project: "app", brief: "First job\nwith details", id: "app-70", type: "quick", queue: item.id });
    const turnEnds = () => d.runners.get("app-70")!.store.read().filter((e) => e.type === "turn_end").length;
    await until(() => d.runners.get("app-70")!.store.read().some((e) => e.type === "tool_result"), "report");
    const open = (await workers(d)).open;
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ agent: "app-70", role: "worker", project: "app", title: "First job", branch: "kmalu/app-70", work: "quick", queue: item.id,
      worktree: d.tasks.get("app-70")!.worktree, recorded: true, turns: 0, live: { state: "working" } });
    expect(open[0]!.live!.doing).toContain("report {");
    expect(open[0]!.live!.model!.key).toBe(d.runners.get("app-70")!.model!.key);
    expect(statSync(join(d.dir, "workers.jsonl")).mode & 0o777).toBe(0o600);
    hold.resolve();
    await until(() => turnEnds() === 1, "first run");
    await d.host.taskClose({ id: "app-70", force: true });
    await Bun.sleep(5);
    await d.host.taskStart({ project: "app", brief: "Second job", id: "app-70", readOnly: true });
    await until(() => turnEnds() === 2, "second run");
    await d.runners.get("app-70")!.whenIdle();

    const now = await workers(d);
    expect(now.open.map((w) => [w.title, w.turns, w.readOnly])).toEqual([["Second job", 1, true]]);
    expect(now.closed).toHaveLength(1);
    const first = now.closed[0]!;
    expect(first).toMatchObject({ key: open[0]!.key, title: "First job", outcome: "done", turns: 1, input: 100, output: 20, cacheRead: 5, cacheWrite: 1, costUsd: 0.25 });
    expect(first.models).toHaveLength(1);
    expect(first.live).toBeUndefined();

    expect(await ask(d, { type: "worker", key: first.key })).toMatchObject({
      type: "worker", worker: { worker: { key: first.key }, brief: "First job\nwith details", transcript: true, turns: [{ input: 100, work: "quick" }] },
    });
    const log = async (key: string, more: { before?: string; limit?: number } = {}) =>
      (await ask(d, { type: "worker_history", key, ...more })) as Extract<DaemonMessage, { type: "worker_history" }>;
    const all = await log(first.key);
    expect(all.more).toBe(false);
    expect(all.entries[0]).toMatchObject({ type: "user" });
    expect(JSON.stringify(all.entries)).toContain("First job");
    expect(JSON.stringify(all.entries)).not.toContain("Second job");
    expect(JSON.stringify((await log(now.open[0]!.key)).entries)).not.toContain("First job");
    expect((await log(first.key, { before: all.entries[1]!.ts })).entries.length).toBeLessThan(all.entries.length);
    // No runner is needed.
    await d.host.taskClose({ id: "app-70", force: true });
    expect((await log(first.key)).entries).toEqual(all.entries);

    for (const key of ["nobody", "app-70", "../sessions/app-70", `../app-70@${first.started}`]) {
      for (const type of ["worker", "worker_history"] as const) expect(await ask(d, { type, key })).toEqual({ type: "error", message: "unknown worker", re: type });
    }
    expect(await ask(d, { type: "worker_history", key: 5 } as unknown as ClientMessage)).toMatchObject({ type: "error", message: "key must be a string" });
  });

  test("insights: limits from health checks and turns, the burn rate, a worker's task list, and machine stats", async () => {
    const config = workspace();
    const hold = Promise.withResolvers<void>();
    const fakes = new FakeAgents({
      "*worker": async (t) => {
        t.usage = { inputTokens: 100, outputTokens: 20, costUsd: 0.25 };
        await hold.promise;
      },
    });
    const window = (usedPercent: number) => [{ name: "week", minutes: 10_080, usedPercent, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }];
    let cpu = 0;
    const { d } = await start(config, fakes, undefined, {
      backend: (spec, role, access) => Object.assign(fakes.factory(spec, role, access), {
        health: async () => ({ ok: true, ...(spec.backend === "codex" ? { limits: window(18) } : {}) }),
        ...(spec.backend === "claude" ? { limits: () => window(7) } : {}),
      }),
      machineReader: async () => ({ cpu: { idle: (cpu += 50), total: cpu * 2 }, memPercent: 40, diskPercent: 60, diskBytes: 1000 }),
    });
    const limits = async () => Object.fromEntries(((await ask(d, { type: "limits" })) as Extract<DaemonMessage, { type: "limits" }>).limits.subscriptions
      .map((s) => [s.label, s.windows.map((w) => w.usedPercent)]));
    expect(await limits()).toEqual({ Claude: [], Codex: [], "OpenCode Go": [] });
    await d.checkHealth();
    expect(await limits()).toEqual({ Claude: [], Codex: [18], "OpenCode Go": [] });
    expect(statSync(join(d.dir, "limits.jsonl")).mode & 0o777).toBe(0o600);

    await d.host.taskStart({ project: "app", brief: "List", id: "app-75", model: "sonnet" });
    const { store } = d.runners.get("app-75")!;
    store.append({ type: "tool_call", id: "l1", name: "TodoWrite", input: { todos: [{ content: "One", status: "completed" }, { content: "Two", status: "in_progress" }] } });
    const open = (await workers(d)).open[0]!;
    expect(open.live!.tasks).toMatchObject({ done: 1, total: 2, items: [{ text: "One", state: "done" }, { text: "Two", state: "doing" }] });
    hold.resolve();
    await until(() => store.read().some((e) => e.type === "turn_end"), "turn");
    await d.runners.get("app-75")!.whenIdle();
    expect((await limits()).Claude).toEqual([7]);
    const { burn } = (await ask(d, { type: "burn" })) as Extract<DaemonMessage, { type: "burn" }>;
    const project = burn.rows.find((r) => r.key === "app")!, worker = burn.rows.find((r) => r.key === open.key)!;
    // A reminder can give the worker a second turn.
    expect(project).toMatchObject({ kind: "project", tokensPerHour: project.turns * 120, costPerHour: project.turns * 0.25 });
    expect(worker).toMatchObject({ kind: "worker", label: "app-75", project: "app" });
    expect(burn.rows.filter((r) => r.kind === "worker")).toHaveLength(1);
    await d.host.taskClose({ id: "app-75", force: true });
    expect(await ask(d, { type: "worker", key: open.key })).toMatchObject({ worker: { tasks: { done: 1, total: 2 } } });
    const machine = (await ask(d, { type: "machine" })) as Extract<DaemonMessage, { type: "machine" }>;
    expect(machine.machine.host.cores).toBeGreaterThan(0);
  });

  test("worker history: a restart keeps open runs, closes runs whose task is gone, and records tasks of an older kmalu", async () => {
    const config = workspace();
    const fakes = new FakeAgents({ "*worker": async (t) => t.say("ok") });
    const first = await start(config, fakes);
    await first.d.host.taskStart({ project: "app", brief: "Stays", id: "app-71" });
    await first.d.host.taskStart({ project: "app", brief: "No record", id: "app-72" });
    for (const id of ["app-71", "app-72"]) await until(() => first.d.runners.get(id)!.store.read().some((e) => e.type === "turn_end"), id);
    const key = first.d.workers.open("app-71")!.key;
    await first.d.stop();
    running.splice(running.indexOf(first.d), 1);

    const file = join(first.d.dir, "workers.jsonl");
    const lines = readFileSync(file, "utf8").trim().split("\n").filter((l) => !l.includes("app-72"));
    const started = "2026-01-01T10:00:00.000Z", last = new Date(Date.now() - 60_000).toISOString();
    const lost = { agent: "app-73", role: "worker", project: "app", title: "Lost", started, key: `app-73@${started}` };
    writeFileSync(file, [...lines, JSON.stringify(lost)].join("\n") + "\n");
    writeFileSync(join(first.d.dir, "sessions", "app-73.jsonl"), JSON.stringify({ ts: last, type: "user", text: "x" }) + "\n");

    const { d } = await start(config, fakes);
    const r = await workers(d);
    expect(r.open.map((w) => w.title).sort()).toEqual(["No record", "Stays"]);
    expect(r.open.find((w) => w.title === "Stays")!.key).toBe(key);
    expect(r.closed).toMatchObject([{ agent: "app-73", closed: last, outcome: "closed" }]);
  });

  test("worker history: each reviewer gets a run; a worker that failed ends as failed", async () => {
    const fakes = new FakeAgents({
      "*worker": async () => {},
      "*reviewer": async (t) => {
        await t.call("report", { kind: "done", text: JSON.stringify({ verdict: "approve", summary: "ok", findings: [] }) });
      },
    });
    const { d } = await start(workspace(), fakes);
    await d.host.taskStart({ project: "app", brief: "Do it", id: "app-74" });
    await d.runners.get("app-74")!.whenIdle();
    await d.host.reviewRun({ caller: ORCH, role: "orchestrator", task: "app-74" });
    expect(d.workers.all().filter((w) => w.role === "reviewer")).toHaveLength(4);
    await until(() => d.host.snapshot().length === 0, "review done", 8000);
    const reviewers = (await workers(d)).closed;
    expect(reviewers).toHaveLength(4);
    for (const w of reviewers) {
      expect(w).toMatchObject({ role: "reviewer", reviewOf: "app-74", title: "Review of app-74", project: "app", work: "review", branch: "kmalu/app-74",
        readOnly: true, outcome: "done", turns: 1 });
    }
    d.bus.setState("app-74", "failed", "no model left");
    await d.host.taskClose({ id: "app-74", force: true });
    expect((await workers(d)).closed.find((w) => w.agent === "app-74")!.outcome).toBe("failed");
  });

  test("task_close removes only what kmalu made", async () => {
    const config = workspace();
    const fakes = new FakeAgents({ "*worker": async (t) => void (await t.call("report", { kind: "progress", text: "hi" })) });
    const { d, herd } = await start(config, fakes);
    await d.host.taskStart({ project: "app", brief: "x", id: "app-6" });
    const task = d.tasks.get("app-6")!;
    await d.runners.get("app-6")!.whenIdle();
    writeFileSync(join(task.worktree, "new.txt"), "work\n");
    expect(await d.host.taskClose({ id: "app-6" })).toContain("uncommitted changes");
    git(task.worktree, "add", ".");
    git(task.worktree, "commit", "-q", "-m", "work");
    const out = await d.host.taskClose({ id: "app-6" });
    expect(out).toContain("removed worktree");
    expect(out).toContain("branch kmalu/app-6 kept (not merged)");
    expect(existsSync(task.worktree)).toBe(false);
    expect(git(task.repo, "branch", "--list", "kmalu/app-6")).toContain("kmalu/app-6");
    expect(herd.closed).toEqual([task.pane!]);
    expect(d.runners.has("app-6")).toBe(false);
  });

  test("an urgent order stops the worker's turn and is delivered at once", async () => {
    const config = workspace();
    let release = () => {};
    const fakes = new FakeAgents({
      [ORCH]: async (t) => {
        if (t.input.includes("stop it")) await t.call("order", { to: "app-7", text: "Stop and report.", urgent: true });
      },
      "*worker": async (t) => {
        if (t.n === 1) {
          await new Promise<void>((r) => {
            release = r;
            t.signal.addEventListener("abort", () => r());
          });
          return;
        }
        if (t.input.includes("URGENT")) await t.call("report", { kind: "done", text: "stopped" });
      },
    });
    const { d } = await start(config, fakes);
    await d.host.taskStart({ project: "app", brief: "Long job.", id: "app-7" });
    await until(() => fakes.inputs("app-7").length === 1);
    d.userInput(ORCH, "stop it");
    await until(() => d.bus.log.read().some((e) => e.kind === "report" && e.text === "stopped"), "urgent order handled");
    release();
    expect(d.runners.get("app-7")!.store.read().some((e) => e.type === "turn_end" && e.stopReason === "interrupted")).toBe(true);
  });

  test("planning mode: the orchestrator plans on the plan model, keeps its tools, saves the plan, and goes back at plan_done", async () => {
    const config = workspace();
    const seen: { input: string; key: string }[] = [];
    const results: Record<string, { text: string; isError: boolean }> = {};
    const fakes = new FakeAgents({
      [ORCH]: async (t) => {
        // After a model switch the input starts with the hand-over (the old transcript): match the request only.
        const input = t.input.split("\n\n").at(-1)!;
        seen.push({ input, key: t.spec.key });
        if (input.includes("save too early")) results.early = await t.call("plan_save", { text: "x" });
        if (input.includes("let's plan")) results.start = await t.call("plan_start", { topic: "Login flow: passkeys" });
        if (input.includes("planning mode is on")) results.again = await t.call("plan_start", { topic: "Other" });
        if (input.includes("quit planning")) results.unsaved = await t.call("plan_done", {});
        if (input.includes("decided")) results.save = await t.call("plan_save", { text: "# Login flow\n\n- passkeys first\n" });
        if (input.includes("side job")) results.side = await t.call("task_start", { project: "app", brief: "Fix the typo.", id: "app-side" });
        if (input === "go") {
          results.done = await t.call("plan_done", {});
          results.work = await t.call("task_start", { project: "app", brief: "Build it.", id: "app-login", attach: [/Plan file: (\S+\.md)/.exec(results.start!.text)![1]!] });
        }
      },
    });
    const { d } = await start(config, fakes);
    const orch = d.runners.get(ORCH)!;
    const turns = (n: number) => until(() => seen.length >= n, `${n} turns`).then(() => orch.whenIdle());

    d.userInput(ORCH, "save too early");
    await turns(1);
    expect(results.early!.isError).toBe(true);
    expect(seen[0]!.key).toBe("sol");

    d.userInput(ORCH, "let's plan the login");
    // kmalu queues a turn: the planning model opens the planning.
    await turns(3);
    expect(results.start!.text).toContain("Planning mode is on for: Login flow: passkeys");
    expect(seen[2]!.key).toBe("opus");
    expect(seen[2]!.input).toContain("planning mode is on");
    expect(results.again!.isError).toBe(true);
    const file = d.planning!.file;
    expect(file).toMatch(/^plans\/\d{4}-\d{2}-\d{2}-login-flow-passkeys\.md$/);
    expect(fakes.last(ORCH)!.starts.at(-1)!.systemPrompt).toContain("## Planning mode (on)");
    expect(fakes.last(ORCH)!.starts.at(-1)!.systemPrompt).toContain(file);
    expect(d.status().find((a) => a.id === ORCH)!.model).toMatchObject({ key: "opus", mode: "planning" });
    expect(d.bus.log.read().some((e) => e.kind === "event" && e.text.includes("planning mode on: Login flow"))).toBe(true);

    // Unsaved plans are not dropped by accident; other work goes on while planning.
    d.userInput(ORCH, "quit planning");
    await turns(4);
    expect(results.unsaved!.text).toContain("does not exist");
    d.userInput(ORCH, "side job");
    await turns(5);
    expect(results.side!.isError).toBe(false);
    expect(d.runners.has("app-side")).toBe(true);
    d.userInput(ORCH, "decided: passkeys first");
    await turns(6);
    expect(readFileSync(join(config.dir, file), "utf8")).toBe("# Login flow\n\n- passkeys first\n");

    // A restart keeps planning mode.
    await d.stop();
    running.splice(running.indexOf(d), 1);
    const again = await start(config, fakes);
    expect(again.d.planning?.file).toBe(file);
    expect(again.d.runners.get(ORCH)!.assignment).toEqual({ chain: "plan", fallback: "orchestrator" });
    expect(again.d.systemPrompt("orchestrator")).toContain("## Planning mode (on)");
    const orch2 = again.d.runners.get(ORCH)!;

    again.d.userInput(ORCH, "go");
    await until(() => !!results.work, "work started").then(() => orch2.whenIdle());
    expect(results.done!.text).toContain("Planning mode is off");
    expect(results.work!.isError).toBe(false);
    // task_start returns before the new worker gets its first input: wait for it.
    await until(() => fakes.inputs("app-login").length > 0, "worker got its brief");
    expect(fakes.inputs("app-login").join("\n")).toContain("passkeys first");
    expect(again.d.planning).toBeUndefined();
    expect(orch2.assignment).toEqual({ chain: "orchestrator" });
    expect(again.d.systemPrompt("orchestrator")).not.toContain("Planning mode");
    const n = seen.length;
    again.d.userInput(ORCH, "status?");
    await until(() => seen.length > n, "next turn").then(() => orch2.whenIdle());
    expect(seen.at(-1)!.key).toBe("sol");
    expect(fakes.last(ORCH)!.starts.at(-1)!.systemPrompt).not.toContain("Planning mode");
    expect(again.d.bus.log.read().some((e) => e.kind === "event" && e.text.includes("Opus planning mode off, now Sol"))).toBe(true);
  });

  test("planning mode from a view: plan_start and plan_done run the daemon code, errors come back, status and pushes follow", async () => {
    const config = workspace();
    const inputs: string[] = [];
    const fakes = new FakeAgents({ [ORCH]: async (t) => void inputs.push(t.input.split("\n\n").at(-1)!) });
    const { d } = await start(config, fakes);
    const orch = d.runners.get(ORCH)!;
    const view = await connect(d.socketPath);
    const got: DaemonMessage[] = [];
    view.on((m) => got.push(m));
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait((m) => m.type === "welcome");
    const reply = async (m: Parameters<typeof view.send>[0]) => {
      const n = got.length;
      view.send(m);
      await until(() => got.slice(n).some((x) => (x.type === "ok" || x.type === "error") && x.re === m.type), `reply to ${m.type}`);
      return got.slice(n).find((x) => (x.type === "ok" || x.type === "error") && x.re === m.type)!;
    };
    const status = async () => {
      const n = got.length;
      view.send({ type: "status" });
      await until(() => got.slice(n).some((x) => x.type === "status"));
      return got.slice(n).find((x) => x.type === "status") as Extract<DaemonMessage, { type: "status" }>;
    };

    expect((await status()).planning).toBeUndefined();
    expect(await reply({ type: "plan_done" })).toMatchObject({ type: "error", message: "Planning mode is off." });
    expect(await reply({ type: "plan_start", topic: "  " })).toMatchObject({ type: "error" });
    expect(await reply({ type: "plan_start", topic: "Login", file: "../x.md" })).toMatchObject({ type: "error" });

    // Start: the orchestrator gets the opening input; the views get a planning push.
    expect(await reply({ type: "plan_start", topic: "Login flow" })).toEqual({ type: "ok", re: "plan_start" });
    const push = got.find((m) => m.type === "planning");
    expect(push).toMatchObject({ type: "planning", planning: { topic: "Login flow" } });
    const file = d.planning!.file;
    expect(push).toMatchObject({ planning: { file, since: d.planning!.since } });
    expect((await status()).planning).toEqual({ topic: "Login flow", file, since: d.planning!.since });
    await until(() => inputs.some((i) => i.includes("planning mode is on (Alex started it). Topic: Login flow")), "opening input");
    await orch.whenIdle();
    expect(d.status().find((a) => a.id === ORCH)!.model).toMatchObject({ key: "opus", mode: "planning" });

    expect(await reply({ type: "plan_start", topic: "Other" })).toMatchObject({ type: "error", message: expect.stringContaining("on already for: Login flow") });
    // Not saved: refused with the reason; planning stays on.
    expect(await reply({ type: "plan_done" })).toMatchObject({ type: "error", message: expect.stringContaining("not saved") });
    expect(d.planning?.topic).toBe("Login flow");

    // Saved: the orchestrator is told to start the work for the plan.
    d.planSave("# Login\n");
    let n = got.length;
    expect(await reply({ type: "plan_done" })).toEqual({ type: "ok", re: "plan_done" });
    expect(got.slice(n).find((m) => m.type === "planning")).toEqual({ type: "planning", planning: null });
    expect(d.planning).toBeUndefined();
    expect(orch.assignment).toEqual({ chain: "orchestrator" });
    await until(() => inputs.some((i) => i.includes(`Alex ended planning mode for: Login flow. Start the work for the plan now with task_start, with "${file}" in attach.`)), "start work input");
    await orch.whenIdle();
    expect((await status()).planning).toBeUndefined();

    // Force drops an unsaved plan, and the orchestrator is told not to start work.
    expect(await reply({ type: "plan_start", topic: "Search" })).toEqual({ type: "ok", re: "plan_start" });
    await orch.whenIdle();
    n = got.length;
    expect(await reply({ type: "plan_done", force: true })).toEqual({ type: "ok", re: "plan_done" });
    expect(got.slice(n).find((m) => m.type === "planning")).toEqual({ type: "planning", planning: null });
    await until(() => inputs.some((i) => i.includes("Alex dropped the plan for: Search")), "drop input");
    view.close();
  });

  test("kmalu plan start and done talk to the daemon; errors and bad usage exit non-zero", async () => {
    const config = workspace();
    const fakes = new FakeAgents({ [ORCH]: async () => {} });
    const { d } = await start(config, fakes);
    const out: string[] = [];
    const err: string[] = [];
    const run = (...args: string[]) => planMain(args, (l) => out.push(l), (l) => err.push(l));
    expect(await run("start")).toBe(2);
    expect(await run("done", "--file", "x.md")).toBe(2);
    expect(await run("start", "Search", "--file", "plans/search.md", config.dir)).toBe(0);
    expect(out.at(-1)).toBe("kmalu: planning mode is on: Search (plan file plans/search.md)");
    expect(d.planning?.file).toBe("plans/search.md");
    expect(await run("done", config.dir)).toBe(1);
    expect(err.at(-1)).toContain("not saved");
    expect(await run("done", "--force", config.dir)).toBe(0);
    expect(d.planning).toBeUndefined();
  });

  test("covered escalation: a stuck worker on GLM with OpenAI and Anthropic out moves to Grok high", async () => {
    const config = workspace();
    const fakes = new FakeAgents({
      "*worker": async (t) => {
        if (t.spec.key === "glm-5.3-flash") await t.call("ask", { kind: "blocked", text: "I am stuck", nonblocking: true });
        else await t.call("report", { kind: "done", text: `on ${t.spec.key}:${t.spec.effort}` });
      },
    });
    const { d } = await start(config, fakes);
    for (const key of ["sonnet", "sol"]) d.router.markFailed({ key, provider: key === "sol" ? "openai" : "anthropic" }, { reason: "quota" });
    await d.host.taskStart({ project: "app", brief: "Docs.", id: "app-8", type: "docs" });
    await until(() => d.bus.log.read().some((e) => e.kind === "event" && e.text.includes("moved to Grok 4.7")), "escalation notice");
    d.userInput("app-8", "try again");
    await until(() => d.bus.log.read().some((e) => e.kind === "report" && e.text === "on grok-4.7:high"), "worker on Grok high");
    expect(toldOrch(d, fakes)).toContain("moved to Grok 4.7");
  });

  test("a worker that runs out of models fails, the orchestrator is told, and it carries on when a model is back", async () => {
    const config = workspace({ providers: ["openai", "anthropic"] });
    let haiku = 0;
    const fakes = new FakeAgents({
      "*worker": async (t) => {
        if (++haiku === 1) t.fail("quota");
        await t.call("report", { kind: "done", text: "made it" });
      },
    });
    const { d } = await start(config, fakes);
    await d.host.taskStart({ project: "app", brief: "the job", id: "app-9", model: "haiku" });
    await until(() => d.bus.state("app-9") === "failed", "worker failed");
    await until(() => toldOrch(d, fakes).includes("app-9 has no model left"), "orchestrator told");
    // The cooldown ends: the held brief runs again.
    d.router.setHealth({ key: "haiku", provider: "anthropic" }, { ok: true });
    (d.router as unknown as { cooldowns: Map<string, unknown> }).cooldowns.clear();
    d.retryFailed();
    await until(() => d.bus.log.read().some((e) => e.kind === "report" && e.text === "made it"), "worker carried on");
    expect(fakes.last("app-9")!.inputs.at(-1)).toContain("Carry on with it");
  });
});

describe("kmalu status against a live daemon", () => {
  test("shows the daemon's agents, backends and cooldowns", async () => {
    const config = workspace();
    const app = config.workspace.projects.app!;
    writeFileSync(join(config.dir, "kmalu.toml"), [
      'name = "test"', 'prompt = "AGENTS.md"', 'providers = ["openai", "anthropic", "openrouter", "opencode-go"]',
      "[projects.app]", `folder = "${app.folder}"`, `worktrees = "${app.worktrees}"`, "[open_weights]", 'route = "opencode-go"', "",
    ].join("\n"));
    const { d } = await start(config, new FakeAgents({ [ORCH]: async (t) => t.say("ok") }));
    await d.checkHealth();
    d.router.markFailed({ key: "opus", provider: "anthropic" }, { reason: "quota" });
    d.userInput(ORCH, "hi");
    await until(() => fakes0(d));
    const { main } = await import("../cli");
    const out: string[] = [];
    const errs: string[] = [];
    const code = await main(["status", config.dir, "--json"], (s) => out.push(s), (s) => errs.push(s));
    expect(errs.join("\n")).toBe("");
    expect(code).toBe(0);
    const s = JSON.parse(out.join("\n"));
    const text = JSON.stringify(s);
    expect(text).toContain('"orch"');
    expect(text).toContain("lastActivity");
    expect(s.cooldowns.some((c: { model: string }) => c.model === "opus")).toBe(true);
    expect(s.backends.some((b: { ok: boolean; backend?: string }) => b.ok === true && b.backend === "claude")).toBe(true);
  });
});

const fakes0 = (d: Daemon) => d.status().some((a) => a.id === ORCH && !!a.lastActivity);

describe("kmalu tools (the MCP relay process)", () => {
  test("a real MCP client lists and calls tools through the relay, as its agent only", async () => {
    const config = workspace();
    const { d } = await start(config, new FakeAgents({}));
    await d.host.taskStart({ project: "app", brief: "x", id: "app-10" });
    const spec = d.mcpSpec("app-10");
    const file = spec.env![TOKEN_FILE_ENV]!;
    const token = readFileSync(file, "utf8");
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);

    const bin = join(config.dir, "bin");
    mkdirSync(bin);
    symlinkSync(join(import.meta.dir, "../backend/fixtures/cli.ts"), join(bin, "claude"));
    const argvFile = join(bin, "argv.json");
    const claude = new ClaudeBackend({ backend: "claude", key: "test", model: "model", provider: "anthropic", auth: { kind: "login" } });
    try {
      await claude.start({
        role: "worker", cwd: config.dir, systemPrompt: "", mcpServers: [spec],
        env: { PATH: bin + ":" + dirname(process.execPath), TEST_ARGV_FILE: argvFile, TEST_ROLE: "worker" },
      });
      expect((await Array.fromAsync(claude.send("ok"))).at(-1)?.type).toBe("turn_end");
    } finally {
      await claude.stop();
    }
    const argvJson = readFileSync(argvFile, "utf8");
    expect(argvJson.includes(token)).toBe(false);
    const argv: string[] = JSON.parse(argvJson);
    const relayEnv = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!).mcpServers.kmalu.env;
    expect(relayEnv).toEqual({ [SOCKET_ENV]: d.socketPath, [TOKEN_FILE_ENV]: file });
    expect(relayEnv[TOKEN_ENV]).toBeUndefined();
    const tools = await connect(d.socketPath);
    tools.send({ type: "hello", v: PROTOCOL_VERSION, client: "tools", token });
    await tools.wait(m => m.type === "welcome");
    tools.send({ type: "grant", task: "app-10", grant: "admin" });
    expect(await tools.wait(m => m.type === "error")).toMatchObject({ message: "a tools client cannot send grant" });
    tools.close();
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI_PATH, "tools"], env: relayEnv });
    const client = new McpClient({ name: "test", version: "1" });
    await client.connect(transport);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual(["ask", "claim", "git_fetch", "inbox", "msg", "peers", "release", "report", "request_grant", "review_run", "ship"]);
      const r = (await client.callTool({ name: "report", arguments: { kind: "progress", text: "via relay" } })) as { content: { text: string }[] };
      expect(r.content[0]!.text).toContain("sent");
      expect(d.bus.log.read().at(-1)).toMatchObject({ kind: "report", from: "app-10", text: "via relay" });
      const bad = (await client.callTool({ name: "order", arguments: { to: "x", text: "y" } })) as { isError?: boolean };
      expect(bad.isError).toBe(true);
    } finally {
      await client.close();
    }
    await d.removeAgent("app-10");
    expect(existsSync(file)).toBe(false);
    const orchFile = d.mcpSpec(ORCH).env![TOKEN_FILE_ENV]!;
    expect(existsSync(orchFile)).toBe(true);
    await d.stop();
    expect(existsSync(orchFile)).toBe(false);
  });

  test("[orchestrator] access reaches only the orchestrator's backend and prompt; the default changes nothing", async () => {
    const line = "You may run commands and read files yourself. Project code changes still go to workers.";
    for (const [extra, full] of <[Record<string, unknown>, boolean][]>[
      [{}, false], [{ orchestrator: { access: "tools" } }, false], [{ orchestrator: { access: "full" } }, true],
    ]) {
      const fakes = new FakeAgents({ [ORCH]: async () => {}, "*worker": async () => {} });
      const { d } = await start(workspace(extra), fakes);
      d.runners.get(ORCH)!.input("go");
      await d.runners.get(ORCH)!.whenIdle();
      const orch = fakes.last(ORCH)!;
      expect(orch.access).toEqual(full ? { fullAccess: true } : {});
      expect(orch.starts[0]!.systemPrompt.includes(line)).toBe(full);
      expect(orch.starts[0]!.systemPrompt).toContain("orchestrator for Alex");
      expect(orch.starts[0]!.cwd).toBe(d.config.dir);
      expect(orch.starts[0]!.mcpServers).toHaveLength(1);
      // Workers and reviewers keep their own access and prompts.
      await d.host.taskStart({ project: "app", brief: "x", id: "app-1" });
      await d.runners.get("app-1")!.whenIdle();
      expect(fakes.last("app-1")!.access.fullAccess).toBeUndefined();
      expect(d.systemPrompt("worker")).toBe(fill(WORKER_PROMPT, d.owner));
      expect(d.systemPrompt("reviewer")).toBe(fill(REVIEWER_PROMPT, d.owner));
      const queue = `${fill(ORCHESTRATOR_QUEUE, d.owner)}\n\n${fill(ORCHESTRATOR_QUESTIONS, d.owner)}`;
      expect(d.systemPrompt("orchestrator")).toBe(full ? `You are the orchestrator for Alex.\n\n${line}\n\n${queue}` : `You are the orchestrator for Alex.\n\n${queue}`);
    }
  });

  test("a failed backend start clears the handoff file", async () => {
    const fakes = new FakeAgents({});
    const files: string[] = [];
    const { d } = await start(workspace(), fakes, new FakeHerd(), {
      backend: (spec, role, access) => {
        const backend = fakes.factory(spec, role, access);
        backend.start = async (opts) => {
          const file = opts.mcpServers[0]!.env![TOKEN_FILE_ENV]!;
          expect(existsSync(file)).toBe(true);
          files.push(file);
          throw new Error("fixture startup failure");
        };
        return backend;
      },
    });
    const runner = d.runners.get(ORCH)!;
    runner.input("start");
    await runner.whenIdle();
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => !existsSync(file))).toBe(true);
  });
});

/** An umbrella ("mono") holding two git repos, "alpha" and "beta", a plain folder and a stray file. */
function umbrellaWorkspace(extra: Record<string, unknown> = {}): { config: Config; root: string } {
  const base = workspace();
  const root = join(base.dir, "umb");
  mkdirSync(join(root, "plain"), { recursive: true });
  writeFileSync(join(root, "file.txt"), "x\n");
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(root, name));
    git(join(root, name), "init", "-q", "-b", "main");
    writeFileSync(join(root, name, "README.md"), `${name}\n`);
    git(join(root, name), "add", ".");
    git(join(root, name), "commit", "-q", "-m", "init");
  }
  const projects = { mono: { folder: root, umbrella: true, worktrees: join(base.dir, "wt", "{repo}-{id}"), ...extra } };
  return { config: makeConfig({ owner_name: "Alex", providers: ["openai", "anthropic"], projects }, base.dir), root };
}

describe("umbrella projects", () => {
  test("repo picks a child; each task gets its own worktree, branch and repo", async () => {
    const { config, root } = umbrellaWorkspace();
    const fakes = new FakeAgents({ "*worker": async () => {} });
    const { d } = await start(config, fakes);
    expect(await d.host.taskStart({ project: "mono", brief: "A", id: "u-a", repo: "alpha" })).toContain("started u-a");
    expect(await d.host.taskStart({ project: "mono", brief: "B", id: "u-b", repo: "beta" })).toContain("started u-b");
    const ta = d.tasks.get("u-a")!;
    const tb = d.tasks.get("u-b")!;
    expect(ta.worktree).toBe(join(config.dir, "wt", "alpha-u-a"));
    expect(tb.worktree).toBe(join(config.dir, "wt", "beta-u-b"));
    expect([ta.repo, tb.repo]).toEqual([join(root, "alpha"), join(root, "beta")]);
    expect(readFileSync(join(ta.worktree, "README.md"), "utf8")).toBe("alpha\n");
    expect(readFileSync(join(tb.worktree, "README.md"), "utf8")).toBe("beta\n");
    expect(git(join(root, "alpha"), "branch", "--list", "kmalu/u-a")).toContain("kmalu/u-a");
    expect(git(join(root, "beta"), "branch", "--list", "kmalu/u-a")).toBe("");
    await until(() => fakes.inputs("u-a").length > 0, "brief");
    expect(fakes.inputs("u-a")[0]).toContain("Repo: alpha");
    expect(await d.host.taskStatus({ id: "u-b" })).toContain("mono/beta, kmalu/u-b");
    expect(await d.host.taskClose({ id: "u-a" })).toContain("removed worktree");
    expect(existsSync(ta.worktree)).toBe(false);
    expect(existsSync(tb.worktree)).toBe(true);
    expect(git(join(root, "alpha"), "branch", "--list", "kmalu/u-a")).toBe("");
  });

  test("bad repo input is refused and starts nothing", async () => {
    const { config, root } = umbrellaWorkspace();
    symlinkSync(config.dir, join(root, "escape"));
    const { d } = await start(config, new FakeAgents({}));
    const bad = ["", ".", "..", "../umb", "/etc", join(root, "alpha"), "alpha/", "a/b", "a\\b", "plain", "file.txt", "missing", "escape"];
    for (const repo of bad) {
      expect(await d.host.taskStart({ project: "mono", brief: "x", id: "u-bad", repo })).toContain("cannot start u-bad");
      expect(d.tasks.has("u-bad")).toBe(false);
    }
    expect(await d.host.taskStart({ project: "mono", brief: "x", id: "u-bad" })).toContain("give repo");
    expect(existsSync(join(config.dir, "wt"))).toBe(false);
  });

  test("a project that is not an umbrella refuses repo", async () => {
    const { d } = await start(workspace(), new FakeAgents({}));
    expect(await d.host.taskStart({ project: "app", brief: "x", id: "n-1", repo: "alpha" })).toContain("not an umbrella");
    expect(d.tasks.has("n-1")).toBe(false);
  });

  test("a read-only task without repo runs in the umbrella: no worktree, survives a restart, closes clean", async () => {
    const { config, root } = umbrellaWorkspace({ read_only: true });
    const fakes = new FakeAgents({ "*worker": async () => {} });
    const first = await start(config, fakes);
    expect(await first.d.host.taskStart({ project: "mono", brief: "Survey.", id: "u-ro" })).toContain("no worktree, no branch");
    const t = first.d.tasks.get("u-ro")!;
    expect([t.worktree, t.branch, t.created]).toEqual([root, "", { worktree: false, branch: false }]);
    expect(existsSync(join(config.dir, "wt"))).toBe(false);
    // The umbrella root is the cwd, and the worker's backend gets the read-only policy, not just prompt text.
    await until(() => !!fakes.last("u-ro"), "backend");
    expect(fakes.last("u-ro")!.access).toMatchObject({ readOnly: true, sandbox: "fenced" });
    expect(fakes.last("u-ro")!.starts[0]!.cwd).toBe(root);
    expect(await first.d.host.taskStatus({ id: "u-ro" })).toContain("no worktree");
    expect(await first.d.host.gitFetch({ caller: "u-ro" })).toContain("no worktree");
    expect(await first.d.host.ship({ caller: "u-ro", title: "t", body: "b" })).toContain("no worktree");
    await first.d.stop();
    running.splice(0);

    const second = await start(config, fakes);
    expect(second.d.tasks.get("u-ro")?.worktree).toBe(root);
    // After a restart (resume) the worker is read-only again.
    expect(second.d.runners.get("u-ro")!.access.readOnly).toBe(true);
    expect(await second.d.host.taskClose({ id: "u-ro" })).toBe("closed u-ro");
    expect(existsSync(join(root, "alpha", ".git"))).toBe(true);
    expect(git(join(root, "alpha"), "branch", "--list")).not.toContain("kmalu/");
    expect(second.d.tasks.has("u-ro")).toBe(false);
  });

  test("read-only comes from the task override or the project, and only then; sandbox off does not lift it", async () => {
    const { config } = umbrellaWorkspace();
    config.workspace.workers.sandbox = "off";
    const fakes = new FakeAgents({ "*worker": async () => {} });
    const { d } = await start(config, fakes);
    await d.host.taskStart({ project: "mono", brief: "x", id: "u-o", readOnly: true });
    await d.host.taskStart({ project: "mono", brief: "x", id: "u-w", repo: "alpha" });
    await until(() => !!fakes.last("u-o") && !!fakes.last("u-w"), "backends");
    expect(fakes.last("u-o")!.access).toMatchObject({ readOnly: true, sandbox: "off" });
    expect(fakes.last("u-w")!.access).not.toHaveProperty("readOnly");
  });

  test("a task override makes a repo-less task read-only; a writable one still needs repo", async () => {
    const { d } = await start(umbrellaWorkspace().config, new FakeAgents({ "*worker": async () => {} }));
    expect(await d.host.taskStart({ project: "mono", brief: "x", id: "u-w" })).toContain("give repo");
    expect(await d.host.taskStart({ project: "mono", brief: "x", id: "u-o", readOnly: true })).toContain("started u-o");
    expect(d.tasks.get("u-o")!.branch).toBe("");
  });
});

describe("temporary worker grants", () => {
  const task = { id: "demo", project: "app", brief: "Do the task." };
  // Exercise the real CLI and controlling terminal, without inheriting agent markers.
  async function interactive(d: Daemon, args: string[], answer: string, env: Record<string, string> = {}) {
    let output = "";
    let sent = false;
    const p = Bun.spawn([process.execPath, CLI_PATH, ...args, d.config.dir], {
      env: { NO_COLOR: "1", ...env }, timeout: 3000,
      terminal: { data(tty, data) {
        output += Buffer.from(data).toString();
        if (!sent && output.includes("to confirm:")) {
          sent = true;
          tty.write(answer + "\n");
        }
      } },
    });
    try {
      const code = await p.exited;
      return { code, text: output.replaceAll("\r", "").trim() };
    } finally { p.terminal?.close(); }
  }

  const cli = (d: Daemon, ...args: string[]) => interactive(d, args, `${args[0]} ${args[1]} ${args[2]?.split(":")[0]}`);

  test("redirected input and tool environments cannot confirm, and listing works in a pipe", async () => {
    const { d } = await start(workspace(), new FakeAgents({}));
    await d.host.taskStart(task);
    const pipe = async (...argv: string[]) => {
      const proc = Bun.spawn([process.execPath, CLI_PATH, ...argv, d.config.dir], {
        env: {}, stdin: new Blob(["grant demo\nrevoke demo\n"]), stdout: "pipe", stderr: "pipe",
      });
      return { code: await proc.exited, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() };
    };
    for (const action of ["grant", "revoke"]) {
      const args = [action, "demo", "admin"];
      expect(await pipe(...args)).toMatchObject({ code: 1, err: expect.stringContaining("TTY") });
      for (const marker of ["KMALU_AGENT", "KMALU_ROLE", TOKEN_ENV, SOCKET_ENV, TOKEN_FILE_ENV]) {
        const denied = await interactive(d, args, action + " demo", { [marker]: "" });
        expect(denied.code).toBe(1);
        expect(denied.text).toContain(marker);
        expect(denied.text).not.toContain("to confirm:");
      }
    }
    expect(await pipe("grants")).toMatchObject({ code: 0, out: "no active grants\n" });
    expect(d.bus.log.read().some(e => e.kind === "grant" || e.kind === "revoke")).toBe(false);
  });

  test("real backend adapters pass the worker markers through fake CLI shells", async () => {
    const fakes = new FakeAgents({});
    const { d } = await start(workspace(), fakes);
    await d.host.taskStart(task);
    const runner = d.runners.get("demo")!;
    await runner.whenIdle();
    const first = fakes.last("demo")!.starts[0]!;
    const cache = runner.access.goCache!;
    expect(cache.root).toBe(join(d.config.dir, ".kmalu-go-cache"));
    expect(first.env).toEqual({ KMALU_AGENT: "demo", KMALU_ROLE: "worker" });
    const bin = join(d.config.dir, "bin");
    mkdirSync(bin);
    const specs: ModelSpec[] = [
      { backend: "claude", key: "test", model: "model", provider: "anthropic", auth: { kind: "login" } },
      { backend: "codex", key: "test", model: "model", provider: "openai", auth: { kind: "login" } },
      { backend: "opencode", key: "test", model: "opencode-go/model", provider: "opencode-go", auth: { kind: "login" } },
    ];
    for (const spec of specs) {
      if (spec.backend === "opencode" && process.platform !== "darwin") continue;
      symlinkSync(join(import.meta.dir, "../backend/fixtures/cli.ts"), join(bin, spec.backend));
      const backend = defaultBackend(spec, "worker", runner.access);
      try {
        await backend.start({ ...first, env: {
          ...first.env, PATH: bin + ":" + dirname(process.execPath), TEST_GRANT_CLI: CLI_PATH,
          TEST_ROLE: "worker", TEST_WRITABLE: JSON.stringify(runner.access.writable ?? []),
          ...(spec.backend === "codex" ? {} : { TEST_GO_CACHE: join(cache.root, cache.instance) }),
        } });
        if (spec.backend === "claude") expect((await Array.fromAsync(backend.send("ok"))).at(-1)?.type).toBe("turn_end");
      } finally { await backend.stop(); }
    }
  });

  test("write and socket grants exclude daemon controls, their ancestors, descendants and aliases", async () => {
    const config = workspace();
    const sockDir = join(config.dir, "sock");
    mkdirSync(sockDir);
    const { d } = await start(config, new FakeAgents({}), undefined, { socketPath: join(sockDir, "d.sock") });
    await d.host.taskStart(task);
    await d.runners.get(task.id)!.whenIdle();
    const alias = join(config.dir, "alias");
    expect(d.runners.get(task.id)!.access.goCache?.controls).toEqual([d.dir, sockDir]);
    symlinkSync(d.dir, alias);
    const safe = join(config.dir, ".kmalu-cache");
    mkdirSync(safe);
    for (const prefix of ["write:", "socket:"]) {
      for (const path of [d.dir, config.dir, dirname(config.dir), sockDir, alias, join(alias, "tokens"), join(d.dir, "sessions")]) {
        const change = d.grants.handle({ type: "grant", task: "demo", grant: prefix + path }, async () => true);
        await expect(change).rejects.toThrow("overlaps kmalu daemon controls");
      }
    }
    expect(d.bus.log.read().filter(e => e.kind === "grant")).toHaveLength(0);
    expect(await d.grants.handle({ type: "grant", task: "demo", grant: "socket:" + safe }, async () => true)).toContain("Granted");
    await d.runners.get(task.id)!.whenIdle();
    await d.stop();
    // A replacement may move its control socket into a formerly safe folder.
    const { d: next } = await start(config, new FakeAgents({}), undefined, { socketPath: join(safe, "d.sock") });
    expect(await next.grants.handle({ type: "grants" }, async () => false)).toBe("no active grants");
    expect(next.bus.log.read().find(e => e.kind === "expire")?.meta?.reason).toBe("expired or invalid");
  });

  test("CLI and socket changes need confirmation; a model tool can only ask", async () => {
    const calls: { text: string; isError: boolean }[] = [];
    const fakes = new FakeAgents({
      demo: async t => {
        if (t.n !== 1) return;
        for (const name of ["grant", "revoke"]) calls.push(await t.call(name, { grant: "admin", why: "test" }));
        calls.push(await t.call("request_grant", { grant: "admin", why: "test", task: "other" }));
      },
    });
    const { d } = await start(workspace(), fakes);
    await d.host.taskStart(task);
    await until(() => calls.length === 3);
    expect(calls.map(c => c.isError)).toEqual([true, true, true]);
    expect(d.questions()).toHaveLength(0);
    const refused = await interactive(d, ["grant", "demo", "admin"], "yes");
    expect(refused.code).toBe(1);
    expect(refused.text).toContain(`kmalu grant 'demo' 'admin' --for 2h '${d.config.dir}'`);
    expect(refused.text).toContain("confirmation failed");
    for (const client of ["cli", "view"] as const) {
      const c = await connect(d.socketPath);
      c.send({ type: "hello", v: PROTOCOL_VERSION, client });
      await c.wait(m => m.type === "welcome");
      c.send({ type: "grant", task: "demo", grant: "admin" });
      if (client === "cli") {
        await c.wait(m => m.type === "grant_prompt");
        expect(d.tasks.get("demo")?.grants).toBeUndefined();
        c.send({ type: "grant_confirm", id: "wrong" });
      }
      expect(await c.wait(m => m.type === "error")).toMatchObject({ type: "error" });
      c.close();
    }
    expect(await cli(d, "grants")).toEqual({ code: 0, text: "no active grants" });
    expect(d.bus.log.read().filter(e => e.kind === "grant")).toHaveLength(0);
  });

  test("a worker request opens an approval; chat text, the orchestrator and the worker cannot answer it; one yes from a view grants", async () => {
    const config = workspace();
    const target = join(config.dir, "cache");
    mkdirSync(target);
    symlinkSync(target, join(config.dir, "cache-link"));
    const results: { text: string; isError: boolean }[] = [];
    const fakes = new FakeAgents({
      demo: async t => {
        if (results.length) return;
        results.push(await t.call("request_grant", { grant: "write:" + join(config.dir, "cache-link"), why: "build cache", for: "30m" }));
      },
      [ORCH]: async t => {
        // An orchestrator that tries to answer: it has no tool for it.
        if (t.input.includes("requests write:")) results.push(await t.call("answer", { id: "x", text: "yes" }));
      },
    });
    let now = Date.UTC(2026, 0, 1);
    const { d } = await start(config, fakes, undefined, { grantClock: () => now });
    await d.host.taskStart(task);
    const runner = d.runners.get("demo")!;
    await until(() => d.questions().length === 1 && results.length >= 1);
    expect(results[0]).toMatchObject({ isError: false });
    expect(results[0]!.text).toContain(`write:${target} (30m) is waiting for Alex`);
    const q = d.questions()[0]!;
    expect(q).toMatchObject({ kind: "approval", agent: "demo", from: "demo", tool: "kmalu grant", options: ["yes", "no"] });
    expect(q.input).toContain(`kmalu grant 'demo' 'write:${target}' --for 30m '${config.dir}'`);
    expect(q.input).toContain(`Task started ${d.tasks.get("demo")!.at}`);
    expect(q.text).toContain('Worker reason (untrusted): "build cache"');
    expect(d.bus.log.read().find(e => e.kind === "request_grant")).toMatchObject({ from: "demo", to: ORCH });
    await until(() => toldOrch(d, fakes).includes("Do not relay it"));
    expect(toldOrch(d, fakes)).not.toContain("kmalu grant '");

    // Text to the orchestrator never grants, and neither does its own tool.
    d.userInput(ORCH, "approve the grant");
    d.userInput(ORCH, "yes");
    await d.runners.get(ORCH)!.whenIdle();
    expect(d.tasks.get("demo")!.grants).toBeUndefined();
    expect(d.questions().map(x => x.id)).toEqual([q.id]);
    // The worker's own tools connection cannot reply.
    const tools = await connect(d.socketPath);
    tools.send({ type: "hello", v: PROTOCOL_VERSION, client: "tools", token: readFileSync(d.mcpSpec("demo").env![TOKEN_FILE_ENV]!, "utf8") });
    await tools.wait(m => m.type === "welcome");
    tools.send({ type: "user_reply", re: q.id, text: "yes" });
    expect(await tools.wait(m => m.type === "error")).toMatchObject({ message: "a tools client cannot send user_reply" });
    tools.close();
    expect(d.tasks.get("demo")!.grants).toBeUndefined();
    // A fenced worker's sockets never cover the daemon socket.
    expect(d.socketPath.startsWith(runner.access.writable?.[0] ?? "/nowhere/")).toBe(false);
    expect(d.socketPath.startsWith(d.tasks.get("demo")!.worktree + "/")).toBe(false);

    await runner.whenIdle();
    const session = runner.session!.id;
    const view = await connect(d.socketPath);
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait(m => m.type === "welcome");
    const closed = view.wait(m => m.type === "questions" && m.questions.length === 0);
    const told = view.wait(m => m.type === "notice" && m.text.includes("Granted demo write:"));
    view.send({ type: "user_reply", re: q.id, text: "yes" });
    await Promise.all([closed, told]);
    view.close();
    expect(d.tasks.get("demo")!.grants).toEqual([{ name: "write:" + target, issued: now, expires: now + 1800000 }]);
    const audit = d.bus.log.read().filter(e => e.kind === "grant");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ from: "user", to: "demo", meta: { taskStarted: d.tasks.get("demo")!.at, reason: "owner", grants: [{ name: "write:" + target }] } });
    expect(d.bus.log.verify().ok).toBe(true);
    await until(() => fakes.inputs("demo").some(i => i.includes("Granted demo write:") && i.includes("Access changes at the turn edge")));
    await runner.whenIdle();
    expect(fakes.last("demo")!.access.writable).toContain(target);
    expect(fakes.last("demo")!.starts[0]!.resumeId).toBe(session);
    expect(toldOrch(d, fakes)).toContain("Granted demo write:");
    expect((await cli(d, "grants")).text).toContain(`demo write:${target} until 2026-01-01T00:30:00.000Z`);
    expect(d.grants.asks.size).toBe(0);
  });

  test("deny, a changed destination, bad requests, duplicates and closing the task", async () => {
    const config = workspace();
    const sockDir = join(config.dir, "sock");
    mkdirSync(sockDir);
    const fakes = new FakeAgents({});
    const { d } = await start(config, fakes, undefined, { socketPath: join(sockDir, "d.sock") });
    await d.host.taskStart(task);
    await d.host.taskStart({ ...task, id: "ro", readOnly: true });
    await d.runners.get("demo")!.whenIdle();
    const one = () => d.questions()[0]!;

    // Checked at request time with the CLI rules. Nothing opens and nothing is logged.
    for (const [id, grant, period] of [["demo", "write:" + d.dir], ["demo", "socket:" + sockDir], ["demo", "write:" + config.dir],
      ["demo", "host:*.example.org"], ["demo", "socket:relative"], ["demo", "write:" + join(config.dir, "missing")],
      ["demo", "admin", "25h"], ["demo", "admin", "2 hours"], ["ro", "admin"], ["ro", "write:" + sockDir], [ORCH, "admin"], ["nobody", "admin"]])
      expect(() => d.grants.ask(id!, grant!, "why", period)).toThrow();
    expect(() => d.grants.ask("demo", "admin", "two\nlines")).toThrow("single-line");
    expect(d.questions()).toHaveLength(0);
    expect(d.bus.log.read().some(e => e.kind === "request_grant")).toBe(false);

    // Deny: a record, a notice to the worker and the orchestrator, no grant.
    d.grants.ask("demo", "admin", "needs docker");
    expect(() => d.grants.ask("demo", "admin", "again")).toThrow("already waits");
    d.userReply(one().id, "no: not today");
    expect(d.questions()).toHaveLength(0);
    expect(d.tasks.get("demo")!.grants).toBeUndefined();
    expect(d.bus.log.read().find(e => e.kind === "deny")).toMatchObject({ from: "user", to: "demo", meta: { grant: "admin", reason: "not today" } });
    await until(() => fakes.inputs("demo").some(i => i.includes("Alex denied admin for demo: not today")));
    expect(toldOrch(d, fakes)).toContain("Alex denied admin");

    // The destination is checked again at approval.
    const a = join(config.dir, "a");
    const b = join(config.dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    symlinkSync(a, join(config.dir, "link"));
    d.grants.ask("demo", "write:" + join(config.dir, "link"), "why");
    rmSync(join(config.dir, "link"));
    symlinkSync(b, join(config.dir, "link"));
    expect(() => d.userReply(one().id, "yes")).toThrow("grant destination changed");
    expect(d.questions()).toHaveLength(0);
    expect(d.tasks.get("demo")!.grants).toBeUndefined();
    await until(() => fakes.inputs("demo").some(i => i.includes("refused at approval: grant destination changed")));

    // Host grants on a non-Claude backend say so in the question.
    await d.host.taskStart({ ...task, id: "cx", model: "sol" });
    d.grants.ask("cx", "host:example.org", "why");
    expect(one().text).toContain("Inactive on the current backend (codex)");
    // Closing the task takes its request away and tells the orchestrator.
    await d.host.taskClose({ id: "cx" });
    expect(d.questions()).toHaveLength(0);
    await until(() => toldOrch(d, fakes).includes("host:example.org on cx expired: the task closed"));
    expect(d.bus.log.read().some(e => e.kind === "grant")).toBe(false);
  });

  test("a phone needs a passkey assertion to approve a grant request", async () => {
    const fakes = new FakeAgents({});
    const config = workspace({ web: { listen: "0.0.0.0:0", allow: ["10.0.0.5"] }, phone: { enabled: true, rp_id: TEST_RP_ID, app_origins: [TEST_ORIGIN] } });
    const { d } = await start(config, fakes, undefined, { webLog: () => {} });
    await d.host.taskStart(task);
    await d.runners.get("demo")!.whenIdle();
    const { device, passkey } = pairTestPhone(d.devices);
    const phone = new TestPhone({ workspace: "test", device });
    const c = await connectPhone(`wss://127.0.0.1:${d.web!.port}/phone`, phone);
    await c.next(m => m.type === "welcome");
    const signer = new TestPhone({ workspace: "test", passkey });
    signer.th3 = phone.th3;
    d.grants.ask("demo", "admin", "needs docker");
    const q = d.questions()[0]!;
    c.send({ type: "user_reply", re: q.id, text: "yes" });
    expect(await c.next(m => m.type === "error")).toEqual({ type: "error", re: q.id, message: "approval_needs_passkey" });
    expect(() => d.userReply(q.id, "yes", { phone: device.id, passkey: false })).toThrow("approval_needs_passkey");
    // A deny is an answer to an approval too: it needs the passkey as well.
    c.send({ type: "user_reply", re: q.id, text: "no" });
    expect(await c.next(m => m.type === "error")).toMatchObject({ re: q.id, message: "approval_needs_passkey" });
    c.send({ type: "user_reply", re: q.id, text: "yes", webauthn: signer.approve("other", "yes") });
    expect(await c.next(m => m.type === "error")).toMatchObject({ re: q.id, message: "approval_needs_passkey" });
    expect(d.questions().map(x => x.id)).toEqual([q.id]);
    expect(d.tasks.get("demo")!.grants).toBeUndefined();
    expect(d.bus.log.read().some(e => e.kind === "grant" || e.kind === "deny")).toBe(false);
    c.send({ type: "user_reply", re: q.id, text: "yes", webauthn: signer.approve(q.id, "yes") });
    await until(() => d.tasks.get("demo")!.grants?.length === 1);
    expect(d.tasks.get("demo")!.grants![0]!.name).toBe("admin");
    expect(d.questions()).toHaveLength(0);
    expect(d.bus.log.read().find(e => e.kind === "grant")).toMatchObject({ from: "user", to: "demo", meta: { reason: "owner" } });
    c.ws.close();
  });

  test("an unanswered request expires and the worker is told", async () => {
    const fakes = new FakeAgents({});
    const { d } = await start(workspace(), fakes, undefined, { grantAskMs: 50 });
    await d.host.taskStart(task);
    await d.runners.get("demo")!.whenIdle();
    const view = await connect(d.socketPath);
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait(m => m.type === "welcome");
    const opened = view.wait(m => m.type === "questions" && m.questions.length === 1);
    d.grants.ask("demo", "host:example.org", "why");
    await opened;
    await view.wait(m => m.type === "questions" && m.questions.length === 0);
    view.close();
    await until(() => fakes.inputs("demo").some(i => i.includes("host:example.org on demo expired: nobody answered in time")));
    expect(d.tasks.get("demo")!.grants).toBeUndefined();
  });

  test("grant, renew, stack and revoke resume the same session and restore the base policy", async () => {
    const fakes = new FakeAgents({});
    let now = Date.UTC(2026, 0, 1);
    const { d } = await start(workspace({ workers: { hosts: ["base.example"] } }), fakes, undefined,
      { grantClock: () => now });
    await d.host.taskStart(task);
    const runner = d.runners.get("demo")!;
    await runner.whenIdle();
    const session = runner.session!.id;
    const base = runner.access;
    const change = async (...args: string[]) => {
      const result = await cli(d, args[0]!, "demo", ...args.slice(1));
      expect(result.code).toBe(0);
      await runner.whenIdle();
      const last = fakes.last("demo")!;
      expect(last.starts[0]!.resumeId).toBe(session);
      expect(last.starts[0]!.env).toEqual({ KMALU_AGENT: "demo", KMALU_ROLE: "worker" });
      return last.access;
    };
    expect(await change("grant", "host:extra.example")).toEqual({ ...base, hosts: ["base.example", "extra.example"] });
    expect((await cli(d, "grants")).text).toContain("2026-01-01T02:00:00.000Z");
    now += 1000;
    await change("grant", "host:extra.example", "--for", "24h");
    expect((await cli(d, "grants")).text.split("\n")).toHaveLength(1);
    expect((await cli(d, "grants")).text).toContain("2026-01-02T00:00:01.000Z");
    const dir = join(d.config.dir, "extra");
    mkdirSync(dir);
    await change("grant", "write:" + dir);
    const narrow = await change("grant", "socket:" + dir);
    expect(narrow).toEqual({ ...base, hosts: ["base.example", "extra.example"], writable: [...base.writable!, dir], sockets: [dir] });
    expect(await change("grant", "admin")).toEqual({ ...narrow, admin: true, sandbox: "off" });
    const refused = await interactive(d, ["revoke", "demo", "all"], "grant demo");
    expect(refused.code).toBe(1);
    expect(refused.text).toContain(`kmalu revoke 'demo' 'all' '${d.config.dir}'`);
    expect((await cli(d, "grants")).text).toContain("demo admin");
    expect(await change("revoke", "admin")).toEqual(narrow);
    expect(await change("revoke", "all")).toEqual(base);
    expect(d.bus.log.verify().ok).toBe(true);
    const audit = d.bus.log.read().filter(e => ["grant", "revoke"].includes(e.kind));
    expect(audit.map(e => e.kind)).toEqual(["grant", "grant", "grant", "grant", "grant", "revoke", "revoke"]);
    expect(audit[0]).toMatchObject({ to: "demo", from: "user", meta: { grants: [{ name: "host:extra.example", expires: Date.UTC(2026, 0, 1, 2) }] } });
  });

  test("active grants survive restart, downtime counts, closing and reusing a task never restores access", async () => {
    const fakes = new FakeAgents({});
    const config = workspace();
    let now = 100;
    const options = { grantClock: () => now };
    const { d } = await start(config, fakes, undefined, options);
    await d.host.taskStart(task);
    await d.runners.get("demo")!.whenIdle();
    const session = d.runners.get("demo")!.session!.id;
    const instance = d.runners.get("demo")!.access.goCache!.instance;
    await cli(d, "grant", "demo", "admin", "--for", "1m");
    await cli(d, "grant", "demo", "host:example.org");
    await d.runners.get("demo")!.whenIdle();
    await d.stop();
    now += 60000;
    const { d: next } = await start(config, fakes, undefined, options);
    await next.runners.get("demo")!.whenIdle();
    const rec = fakes.last("demo")!;
    expect(rec.access).toMatchObject({ sandbox: "fenced", hosts: ["example.org"] });
    expect(rec.starts[0]?.resumeId).toBe(session);
    expect(rec.access.goCache!.instance).toBe(instance);
    expect(rec.inputs[0]).toContain("expired or invalid: admin");
    expect(next.bus.log.read().find(e => e.kind === "expire")).toMatchObject({ to: "demo", meta: { grants: [{ name: "admin" }] } });
    expect((await cli(next, "grants")).text).not.toContain("admin");
    await next.host.taskClose({ id: "demo" });
    await next.host.taskStart(task);
    await next.runners.get("demo")!.whenIdle();
    expect(fakes.last("demo")!.access.hosts).toEqual([]);
    expect(fakes.last("demo")!.access.goCache!.instance).not.toBe(instance);
    expect((await cli(next, "grants")).text).toBe("no active grants");
  });

  test("restart rejects a locally inserted permission without a matching audit entry", async () => {
    const fakes = new FakeAgents({});
    const config = workspace();
    const { d } = await start(config, fakes);
    await d.host.taskStart(task);
    await d.runners.get("demo")!.whenIdle();
    const issued = Date.now();
    d.tasks.get("demo")!.grants = [{ name: "admin", issued, expires: issued + 3600000 }];
    await d.stop();
    const { d: next } = await start(config, fakes);
    expect((await cli(next, "grants")).text).toBe("no active grants");
    await next.runners.get("demo")!.whenIdle();
    expect(fakes.last("demo")!.inputs[0]).toContain("could not be verified");
    expect(next.bus.log.read().find(e => e.kind === "expire")).toMatchObject({ to: "demo", meta: { reason: "unverified at restart" } });
    next.userInput("demo", "continue");
    await next.runners.get("demo")!.whenIdle();
    expect(fakes.last("demo")!.access).toEqual(next.runners.get("demo")!.access);
  });

  test("restoration drops a changed deadline and rejects even a verified admin on a read-only task", async () => {
    const fakes = new FakeAgents({});
    const config = workspace();
    const options = { grantClock: () => 0 };
    const { d } = await start(config, fakes, undefined, options);
    await d.host.taskStart(task);
    await d.runners.get("demo")!.whenIdle();
    await cli(d, "grant", "demo", "admin");
    await cli(d, "grant", "demo", "host:example.org");
    await d.runners.get("demo")!.whenIdle();
    const record = d.tasks.get("demo")!;
    record.readOnly = true;
    record.grants!.find(g => g.name === "host:example.org")!.expires++;
    await d.stop();
    const { d: next } = await start(config, fakes, undefined, options);
    await next.runners.get("demo")!.whenIdle();
    expect(fakes.last("demo")!.access).toMatchObject({ readOnly: true, hosts: [] });
    expect(fakes.last("demo")!.access.admin).toBeUndefined();
    expect(next.bus.log.read().filter(e => e.kind === "expire").map(e => e.meta?.reason)).toEqual(["unverified at restart", "expired or invalid"]);
    expect((await cli(next, "grants")).text).toBe("no active grants");
  });

  test("expiry during a turn withdraws at the next edge and wakes the worker", async () => {
    const gate = Promise.withResolvers<void>();
    let now = 0;
    const fakes = new FakeAgents({ demo: async t => {
      if (t.input.includes("Granted demo admin")) await gate.promise;
      await t.call("report", { kind: "progress", text: "ok" });
    } });
    const { d } = await start(workspace(), fakes, undefined, { grantClock: () => now });
    await d.host.taskStart(task);
    const runner = d.runners.get("demo")!;
    await runner.whenIdle();
    await cli(d, "grant", "demo", "admin");
    await until(() => fakes.inputs("demo").some(i => i.includes("Granted demo admin")));
    now = 7200000;
    d.grants.sweep();
    expect(fakes.last("demo")!.access.admin).toBe(true);
    gate.resolve();
    await runner.whenIdle();
    expect(fakes.last("demo")!.access).toEqual(runner.access);
    expect(fakes.last("demo")!.inputs[0]).toContain("expired or invalid: admin");
  });

  test("task closure invalidates in-flight approval, even with the same task name", async () => {
    const approval = Promise.withResolvers<boolean>();
    const { d } = await start(workspace(), new FakeAgents({}));
    await d.host.taskStart(task);
    const result = d.grants.handle({ type: "grant", task: "demo", grant: "admin" }, () => approval.promise);
    await expect(d.grants.handle({ type: "grant", task: "demo", grant: "admin" }, async () => true)).rejects.toThrow("awaiting approval");
    await d.host.taskClose({ id: "demo" });
    await d.host.taskStart(task);
    approval.resolve(true);
    await expect(result).rejects.toThrow("no longer active");
    expect(d.tasks.get("demo")?.grants).toBeUndefined();
  });

  test("effective read-only, bad task, duration, host and path fail before authorization", async () => {
    const config = workspace();
    config.workspace.projects.app!.read_only = true;
    config.workspace.workers.sandbox = "off";
    const fakes = new FakeAgents({});
    const { d } = await start(config, fakes);
    await d.host.taskStart({ ...task, model: "sol" });
    await d.runners.get("demo")!.whenIdle();
    for (const [id, grant, extra] of [["orch", "admin"], ["nobody", "admin"], ["demo", "admin"], ["demo", "write:" + config.dir],
      ["demo", "host:*"], ["demo", "socket:relative"], ["demo", "host:x", "25h"]]) {
      const bad = await cli(d, "grant", id!, grant!, ...(extra ? ["--for", extra] : []));
      expect(bad.code).toBe(1);
      expect(bad.text).not.toContain("to confirm:");
    }
    const grant = await cli(d, "grant", "demo", "host:example.org");
    expect(grant.code).toBe(0);
    expect(grant.text).toContain("Inactive on the current backend (codex)");
    await d.runners.get("demo")!.whenIdle();
    expect(fakes.last("demo")!.access).toMatchObject({ readOnly: true, hosts: ["example.org"] });
  });
});

describe("intake", () => {
  const issue = {
    __typename: "Issue", number: 7, title: "Fix the login", url: "https://github.com/acme/app/issues/7",
    createdAt: "2026-12-01T09:00:00Z", updatedAt: "2026-12-20T09:00:00Z", repository: { nameWithOwner: "acme/app" },
    author: { login: "sam" }, labels: { nodes: [] }, milestone: null, assignees: { nodes: [{ login: "alex" }] },
  };
  function source() {
    const calls: string[] = [];
    const s: IntakeSource = {
      async search(q) {
        calls.push(q);
        return { data: { viewer: { login: "alex" }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue] } } };
      },
    };
    return { s, calls };
  }

  test("status has intake and projects; intake_refresh polls and pushes; the timer stops with the daemon", async () => {
    const config = workspace({ intake: [{ query: "is:open assignee:@me" }] });
    git(config.workspace.projects.app!.folder, "remote", "add", "origin", "git@github.com:acme/app.git");
    const src = source();
    const fakes = new FakeAgents({ [ORCH]: async () => {} });
    const { d } = await start(config, fakes, new FakeHerd(), { intakeSource: src.s, intakeIntervalMs: 40 });
    await until(() => d.intake.state.items.length === 1);

    const view = await connect(d.socketPath);
    const got: DaemonMessage[] = [];
    view.on((m) => got.push(m));
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait((m) => m.type === "welcome");
    view.send({ type: "status" });
    const st = await view.wait((m) => m.type === "status");
    if (st.type !== "status") throw new Error();
    expect(st.projects).toEqual([{ name: "app", repos: ["acme/app"] }]);
    expect(st.intake?.items).toMatchObject([{ kind: "issue", repo: "acme/app", number: 7, project: "app", assignedToMe: true }]);
    expect(st.intake?.fetched).toBeTruthy();

    view.send({ type: "intake_refresh" });
    expect(await view.wait((m) => m.type === "ok")).toEqual({ type: "ok", re: "intake_refresh" });
    const push = await view.wait((m) => m.type === "intake");
    if (push.type !== "intake") throw new Error();
    expect(push.intake.items[0]!.url).toBe(issue.url);
    expect(existsSync(join(config.dir, ".kmalu", "projects.json"))).toBe(true);
    view.close();

    await until(() => src.calls.length >= 3);
    await d.stop();
    await Bun.sleep(60);
    const n = src.calls.length;
    await Bun.sleep(150);
    expect(src.calls.length).toBe(n);
  });

  test("no [[intake]] blocks: no search, items [], projects still listed", async () => {
    const config = workspace();
    const src = source();
    const fakes = new FakeAgents({ [ORCH]: async () => {} });
    const { d } = await start(config, fakes, new FakeHerd(), { intakeSource: src.s, intakeIntervalMs: 20 });
    const view = await connect(d.socketPath);
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait((m) => m.type === "welcome");
    view.send({ type: "status" });
    const st = await view.wait((m) => m.type === "status");
    if (st.type !== "status") throw new Error();
    expect(st.intake).toEqual({ items: [] });
    expect(st.projects).toEqual([{ name: "app", repos: [] }]);
    await Bun.sleep(80);
    expect(src.calls).toEqual([]);
    view.close();
  });
});

describe("work queue", () => {
  const url = "https://github.com/acme/app/issues/3";

  test("views add and move items, get a queue push for each change, and the queue survives a restart", async () => {
    const config = workspace();
    const { d } = await start(config, new FakeAgents({}));
    const view = await connect(d.socketPath);
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait((m) => m.type === "welcome");
    const ask = async (m: Parameters<typeof view.send>[0]) => {
      const reply = view.wait((x) => x.type === "ok" || x.type === "error");
      view.send(m);
      return reply;
    };

    const pushed = view.wait((m) => m.type === "queue");
    expect(await ask({ type: "queue_add", project: "app", title: "Fix login", source: { kind: "issue", url, repo: "acme/app", number: 3 }, state: "next" })).toEqual({ type: "ok", re: "queue_add" });
    const push = await pushed;
    expect(push.items).toEqual([expect.objectContaining({ id: "q1", project: "app", title: "Fix login", state: "next", addedBy: "user", source: { kind: "issue", url, repo: "acme/app", number: 3 } })]);

    expect(await ask({ type: "queue_add", project: "app", title: "Again", source: { kind: "issue", url } })).toEqual({ type: "error", message: "already in the queue as q1", re: "queue_add" });
    expect(await ask({ type: "queue_add", project: "nope", title: "x" })).toMatchObject({ type: "error", re: "queue_add", message: expect.stringContaining('unknown project "nope"') });
    expect(await ask({ type: "queue_add", project: "", title: "Write docs" })).toEqual({ type: "ok", re: "queue_add" });
    expect(await ask({ type: "queue_move", id: "q2", state: "next", before: "q1" })).toEqual({ type: "ok", re: "queue_move" });
    expect(await ask({ type: "queue_move", id: "q1", state: "working" })).toMatchObject({ type: "error", re: "queue_move", message: expect.stringContaining("task_start") });

    const status = view.wait((m) => m.type === "status");
    view.send({ type: "status" });
    expect((await status).queue!.map((i: { id: string }) => i.id)).toEqual(["q2", "q1"]);
    view.close();

    const file = join(d.dir, "queue.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const before = d.queue.list();
    await d.stop();
    const again = await start(config, new FakeAgents({}));
    expect(again.d.queue.list()).toEqual(before);
    expect(again.d.queue.add({ project: "", title: "c" }, "user").id).toBe("q3");
  });

  test("a broken queue file is kept aside and the daemon starts with an empty queue", async () => {
    const config = workspace();
    mkdirSync(join(config.dir, ".kmalu"), { recursive: true });
    writeFileSync(join(config.dir, ".kmalu", "queue.json"), "{ broken");
    const { d } = await start(config, new FakeAgents({}));
    expect(d.queue.list()).toEqual([]);
    expect(existsSync(join(d.dir, "queue.json"))).toBe(false);
  });

  test("the orchestrator's queue tools, through the relay", async () => {
    const results: Record<string, { text: string; isError: boolean }> = {};
    const fakes = new FakeAgents({
      [ORCH]: async (t) => {
        results.add = await t.call("queue_add", { project: "app", title: "Fix login", source: { kind: "issue", url, repo: "acme/app", number: 3 } });
        results.dup = await t.call("queue_add", { project: "app", title: "Again", source: { kind: "issue", url } });
        results.add2 = await t.call("queue_add", { project: "", title: "Write docs", state: "next" });
        results.move = await t.call("queue_move", { id: "q1", state: "next", before: "q2" });
        results.bad = await t.call("queue_move", { id: "q9", state: "next" });
        results.drop = await t.call("queue_move", { id: "q2", state: "dropped" });
        results.list = await t.call("queue_list", {});
        results.dropped = await t.call("queue_list", { state: "dropped" });
      },
    });
    const { d } = await start(workspace(), fakes);
    d.runners.get(ORCH)!.input("go");
    await d.runners.get(ORCH)!.whenIdle();
    expect(results.add).toEqual({ text: "added q1 (queued, app): Fix login", isError: false });
    expect(results.dup).toEqual({ text: "already in the queue as q1", isError: true });
    expect(results.add2!.text).toBe("added q2 (next): Write docs");
    expect(results.move!.text).toBe("q1 is next (1 of 2)");
    expect(results.bad).toEqual({ text: "unknown queue item q9", isError: true });
    expect(results.drop!.text).toBe("q2 is dropped (1 of 1)");
    expect(results.list!.text).toBe([
      "id  state  project  title      source      task",
      "q1  next   app      Fix login  acme/app#3  -",
      "(0 done and 1 dropped not shown: give state to see them)",
    ].join("\n"));
    expect(results.dropped!.text).toContain("q2  dropped");
    expect(d.queue.get("q1")!.addedBy).toBe("orchestrator");
  });

  test("task_start with queue links the item; task close moves it to done, review or back to next", async () => {
    const config = workspace();
    const queueExec: Exec = async (cmd, cwd) => {
      if (cmd[0] !== "gh") return realExec(cmd, cwd);
      // The worker of app-pr opened a PR without ship: kmalu finds it at close.
      if (cmd[2] === "view" && cmd[3] === "kmalu/app-pr") return { code: 0, out: "https://github.com/acme/app/pull/9\n", err: "" };
      return { code: 1, out: "", err: "no pull requests found" };
    };
    const fakes = new FakeAgents({
      "*worker": async (t) => void (await t.call("report", { kind: t.input.includes("finish me") ? "done" : "progress", text: "ok" })),
    });
    const { d } = await start(config, fakes, new FakeHerd(), { exec: queueExec });
    for (const t of ["Done one", "PR one", "Cancelled one", "Failed one"]) d.queue.add({ project: "app", title: t }, "user");

    // A bad item is refused before any worktree is made.
    expect(await d.host.taskStart({ project: "app", brief: "x", id: "app-bad", queue: "q9" })).toBe("cannot start app-bad: unknown queue item q9");
    expect(d.tasks.has("app-bad")).toBe(false);

    const out = await d.host.taskStart({ project: "app", brief: "finish me", id: "app-done", queue: "q1" });
    expect(out).toContain("queue item q1 is working");
    expect(d.queue.get("q1")).toMatchObject({ state: "working", task: "app-done", agent: "app-done" });
    expect(await d.host.taskStart({ project: "app", brief: "x", id: "app-two", queue: "q1" })).toBe("cannot start app-two: queue item q1 is working already (task app-done)");
    await until(() => !!d.tasks.get("app-done")?.reported);
    expect(await d.host.taskClose({ id: "app-done" })).toContain("queue item q1 is done");
    expect(d.queue.get("q1")!.state).toBe("done");

    await d.host.taskStart({ project: "app", brief: "x", id: "app-pr", queue: "q2" });
    await d.runners.get("app-pr")!.whenIdle();
    expect(await d.host.taskClose({ id: "app-pr" })).toContain("queue item q2 is review (PR https://github.com/acme/app/pull/9)");
    expect(d.queue.get("q2")).toMatchObject({ state: "review", pr: { repo: "acme/app", number: 9, url: "https://github.com/acme/app/pull/9" } });

    await d.host.taskStart({ project: "app", brief: "x", id: "app-cancel", queue: "q3" });
    await d.runners.get("app-cancel")!.whenIdle();
    expect(await d.host.taskClose({ id: "app-cancel" })).toContain("queue item q3 is next");
    expect(d.queue.get("q3")!.task).toBeUndefined();

    // A worker with no model left puts its item back to next; when it runs again, the item is working again.
    await d.host.taskStart({ project: "app", brief: "x", id: "app-fail", queue: "q4" });
    await d.runners.get("app-fail")!.whenIdle();
    d.host.agentFailed("app-fail");
    expect(d.queue.get("q4")).toMatchObject({ state: "next", task: "app-fail" });
    d.bus.setState("app-fail", "working");
    expect(d.queue.get("q4")!.state).toBe("working");

    // A task without a queue item does not ask GitHub at close.
    await d.host.taskStart({ project: "app", brief: "x", id: "app-plain" });
    await d.runners.get("app-plain")!.whenIdle();
    expect(await d.host.taskClose({ id: "app-plain" })).not.toContain("queue");
  });
});

describe("model usage", () => {
  test("each turn end goes to usage.jsonl without its text; `usage` gives the report; bad days are refused", async () => {
    const fakes = new FakeAgents({
      [ORCH]: async (t) => {
        t.say("secret answer");
        t.usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0, reasoningTokens: 50, maxPromptTokens: 6000 };
      },
    });
    const { d } = await start(workspace(), fakes);
    const view = await connect(d.socketPath);
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait((m) => m.type === "welcome");
    view.send({ type: "subscribe", agent: "orchestrator" });
    await view.wait((m) => m.type === "history");
    view.send({ type: "input", agent: "orchestrator", text: "secret prompt" });
    await view.wait((m) => m.type === "event" && m.event.type === "turn_end");

    const file = join(d.config.dir, ".kmalu", "usage.jsonl");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("secret");
    expect(JSON.parse(text.trim())).toMatchObject({ agent: ORCH, role: "orchestrator", work: "orchestrator", project: "", backend: "codex", provider: "openai",
      key: "sol", model: "gpt-6.2-sol", auth: "login", input: 1000, output: 200, cacheRead: 5000, costSource: "builtin", stop: "done" });

    view.send({ type: "usage", days: 7 });
    const answer = await view.wait((m) => m.type === "usage");
    if (answer.type !== "usage") throw new Error();
    expect(answer.usage.days).toHaveLength(7);
    // gpt-6.2-sol: 1000 × $2 + 200 × $10 + 5000 × $0.10, per million.
    expect(answer.usage.rows).toMatchObject([{ model: "gpt-6.2-sol", role: "orchestrator", work: "orchestrator", auth: "login", turns: 1, unpricedTurns: 0 }]);
    expect(answer.usage.rows[0]!.costUsd).toBeCloseTo(0.0045, 9);
    expect(answer.usage.pricesAsOf).toBeTruthy();

    view.send({ type: "usage", days: 5 as 7 });
    expect(await view.wait((m) => m.type === "error")).toMatchObject({ re: "usage" });
    view.close();
  });
});

describe("metrics and demand", () => {
  const soon = (fn: () => void) => {
    queueMicrotask(fn);
    return () => {};
  };
  const zeros = (n: number) => Array(n).fill(0) as number[];

  test("review → done link: one PR state query per poll; MERGED is done and counts as merged, CLOSED is dropped", async () => {
    const asked: { query: string; vars: Record<string, string> }[] = [];
    const src: IntakeSource = {
      async search() {
        return { data: { viewer: { login: "alex" }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
      },
      async prStates(query, vars) {
        asked.push({ query, vars });
        // p0..p3 in review order: merged, closed, open, gone.
        return JSON.parse(readFileSync(join(import.meta.dir, "../intake/fixtures/pr-states.json"), "utf8"));
      },
    };
    const { d } = await start(workspace(), new FakeAgents({}), new FakeHerd(), { intakeSource: src, intakeIntervalMs: 0, metricsLater: soon });
    await d.intake.refresh();
    expect(asked).toEqual([]); // nothing in review: no query

    for (const [n, title] of ["Merged", "Closed", "Open", "Gone"].entries()) {
      const item = d.queue.add({ project: "app", title }, "user");
      const task = `t${n}`;
      d.queue.start(item.id, task, task);
      const repo = title === "Gone" ? "acme/gone" : "acme/app";
      d.queue.taskClosed(task, { pr: { repo, number: 10 + n, url: `https://github.com/${repo}/pull/${10 + n}` }, finished: true });
    }
    const view = await connect(d.socketPath);
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait((m) => m.type === "welcome");
    const pushed = view.wait((m) => m.type === "metrics" && m.metrics.projects[0]!.merged14 === 1);

    await d.intake.refresh();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.vars).toEqual({ o0: "acme", n0: "app", o1: "acme", n1: "app", o2: "acme", n2: "app", o3: "acme", n3: "gone" });
    expect(asked[0]!.query).toContain("pullRequest(number: 10) { state mergedAt }");
    expect(asked[0]!.query).not.toMatch(/body|title|comment/i);
    expect(d.queue.list().map((i) => [i.title, i.state])).toEqual([["Open", "review"], ["Gone", "review"], ["Merged", "done"], ["Closed", "dropped"]]);
    expect(d.metrics.days().at(-1)!.projects.app).toMatchObject({ started: 4, done: 1, merged: 1 });
    const push = await pushed;
    if (push.type !== "metrics") throw new Error();
    expect(push.metrics.projects[0]).toMatchObject({ project: "app", started14: 4, done14: 1, merged14: 1 });

    // The next poll asks only for the two still in review.
    await d.intake.refresh();
    expect(asked[1]!.vars).toEqual({ o0: "acme", n0: "app", o1: "acme", n1: "gone" });
    view.close();
  });

  test("questions count for the asking agent's project; an answer records the wait; status and the demand tool give the rows", async () => {
    const results: Record<string, { text: string; isError: boolean }> = {};
    const fakes = new FakeAgents({
      [ORCH]: async (t) => {
        if (t.input.includes("ask me")) await t.call("ask_user", { question: "Ship it?", options: ["yes", "no"] });
        if (t.input.includes("show demand")) results.demand = await t.call("demand", {});
      },
    });
    const config = workspace();
    const { d } = await start(config, fakes, new FakeHerd(), { metricsLater: soon });
    d.queue.add({ project: "app", title: "Fix login" }, "user");
    d.runners.get(ORCH)!.input("ask me");
    await d.runners.get(ORCH)!.whenIdle();
    const q = d.questions()[0]!;
    expect(d.metrics.metrics().demand).toEqual([
      { project: "app", score: 1, parts: { incoming: 0, prs: 0, queued: 1, questions: 0, assigned: 0 }, history: [...zeros(13), 1] },
      { project: "", score: 1, parts: { incoming: 0, prs: 0, queued: 0, questions: 1, assigned: 0 }, history: [...zeros(13), 1] },
    ]);
    expect(d.metrics.days().at(-1)!.projects[""]!.questionsAsked).toBe(1);

    d.userReply(q.id, "yes");
    expect(d.metrics.metrics().demand.map((r) => r.project)).toEqual(["app"]);
    const today = d.metrics.days().at(-1)!.projects[""]!;
    expect(today.questionsAsked).toBe(1);
    expect(today.questionWaitMs).toHaveLength(1);
    expect(d.metrics.metrics().projects.find((p) => p.project === "")!.questionWaitMs14).toBeGreaterThanOrEqual(0);
    await d.runners.get(ORCH)!.whenIdle();

    d.runners.get(ORCH)!.input("show demand");
    await d.runners.get(ORCH)!.whenIdle();
    expect(results.demand!.isError).toBe(false);
    expect(results.demand!.text.split("\n").slice(0, 2)).toEqual([
      "project  score  incoming  prs  queued  questions  assigned  14 days",
      "app      1      0         0    1       0          0         +1",
    ]);

    const view = await connect(d.socketPath);
    view.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    await view.wait((m) => m.type === "welcome");
    view.send({ type: "status" });
    const st = await view.wait((m) => m.type === "status");
    if (st.type !== "status") throw new Error();
    expect(st.metrics?.demand[0]).toMatchObject({ project: "app", score: 1 });
    expect(st.metrics?.updated).toBeTruthy();
    view.close();

    // After a restart the day line is back and the answered question is not counted again.
    await d.stop();
    const again = await start(config, fakes, new FakeHerd(), { metricsLater: soon });
    expect(again.d.metrics.days().at(-1)!.projects[""]).toMatchObject({ questionsAsked: 1 });
    expect(statSync(join(again.d.dir, "metrics.jsonl")).mode & 0o777).toBe(0o600);
  });
});
