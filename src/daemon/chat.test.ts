import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, renameSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORCH } from "../bus";
import { loadConfig } from "../config";
import { FileState, statePath } from "../router";
import { ModelSummarizer } from "../session";
import { agentRepo } from "../view/links";
import { formatVersion, getVersion } from "../version";
import { Daemon, type DaemonOptions } from "./daemon";
import { FakeAgents, until } from "./fake-agents";
import { daemonCommand } from "./launch";
import { PROTOCOL_VERSION } from "./protocol";
import { connect } from "./server";

const base = `name = "demo"
prompt = "AGENTS.md"
providers = ["openai", "anthropic"]
[web]
listen = "off"
`;
const app = `[projects.app]
folder = "one"
umbrella = true
read_only = true
`;
const other = app.replace("app", "other").replace("one", "two");
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function start(opts: Partial<DaemonOptions> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "chat-")));
  for (const f of ["one", "two"]) mkdirSync(join(dir, f));
  const write = (toml: string) => writeFileSync(join(dir, "kmalu.toml"), toml);
  writeFileSync(join(dir, "AGENTS.md"), "Test workspace.");
  write(base + app);
  const launches: string[][] = [];
  const agents = new FakeAgents({});
  const d = new Daemon({
    config: await loadConfig(dir), backend: agents.factory, healthAtStart: false, healthIntervalMs: 0, retryFailedMs: 0,
    env: {}, platform: "linux", cgroup: "", launch: (cmd) => { launches.push(cmd); }, ...opts,
  });
  await d.start();
  cleanup.push(async () => {
    await d.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const c = await connect(d.socketPath);
  c.send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
  await c.wait((m) => m.type === "welcome");
  c.send({ type: "subscribe", agent: "orchestrator" });
  await c.wait((m) => m.type === "history");
  const chat = async (text: string) => {
    c.send({ type: "input", agent: "orchestrator", text });
    const m = await c.wait((m) => m.type === "event" && m.event.type === "warning");
    if (m.type !== "event" || m.event.type !== "warning") throw new Error("expected a chat notice");
    expect(m.agent).toBe(ORCH);
    return m.event.message;
  };
  return { d, dir, c, write, launches, agents, chat };
}

test("view commands bypass the model. Embedded, unknown and edited input still goes to the agent", async () => {
  const { d, chat, agents, c, launches } = await start();
  expect(await chat(" /version ")).toBe(formatVersion(getVersion()));
  expect(await chat("/help")).toContain("/restart");
  expect(agents.records).toHaveLength(0);
  expect(d.runners.get(ORCH)!.store.read()).toEqual([]);
  const inputs = ["explain /restart", "/restart now", "/restart\n/other", "/restart; echo", "/RESTART", "/foo", " hello "];
  const denied: boolean[] = [];
  agents.brains[ORCH] = async (t) => {
    t.say("/restart");
    denied.push((await t.call("restart_daemon")).isError);
  };
  for (const text of inputs) {
    c.send({ type: "input", agent: ORCH, text });
    await until(() => agents.inputs(ORCH).includes(text));
    await d.runners.get(ORCH)!.whenIdle();
  }
  c.send({ type: "input", agent: ORCH, id: "edit", replace: true, text: "/restart" });
  await until(() => agents.inputs(ORCH).includes("/restart"));
  await d.runners.get(ORCH)!.whenIdle();
  expect(agents.inputs(ORCH)).toEqual([...inputs, "/restart"]);
  expect(denied).toEqual(agents.inputs(ORCH).map(() => true));
  const spec = agents.last(ORCH)!.spec;
  expect(await chat("/version")).toContain(`${spec.backend} / ${spec.model}`);
  expect(launches).toEqual([]);
});

test("reload publishes the task, router, queue and status registry together and leaves a running task alone", async () => {
  const { d, dir, c, write, agents, chat } = await start();
  const hold = Promise.withResolvers<void>();
  agents.brains.first = async (t) => {
    t.signal.addEventListener("abort", () => hold.resolve());
    await hold.promise;
  };
  const task = (project: string, id: string) => d.host.taskStart({ project, id, brief: "Inspect." });
  expect(await task("app", "first")).toContain("started first");
  await until(() => !!agents.last("first"));
  const running = d.runners.get("first")!;
  const before = structuredClone(d.tasks.get("first"));
  write(base + app.replace("one", "two") + other + "[daemon]\nhealth_minutes = 5\n");
  expect((await loadConfig(dir)).workspace.projects.other).toBeDefined();
  expect(await task("other", "second")).toContain("unknown project");
  const status = c.wait((m) => m.type === "status");
  const message = await chat("/reload");
  expect(message).toContain("Active projects: app, other");
  expect(message).toContain("restart required: daemon.health_minutes");
  expect(d.config.workspace.daemon.health_minutes).toBe(60);
  expect(await status).toMatchObject({ projects: [{ name: "app" }, { name: "other" }] });
  expect(d.queue.add({ project: "other", title: "Test" }, "user")).toMatchObject({ project: "other" });
  expect(await task("other", "second")).toContain("started second");
  expect(await task("app", "third")).toContain("started third");
  for (const id of ["second", "third"]) expect(d.tasks.get(id)?.repo).toBe(join(dir, "two"));
  expect(d.tasks.get("first")).toEqual(before);
  const remotes = [{ name: "app", repos: ["example/new"] }];
  expect(agentRepo(d.status().find((a) => a.id === "first"), remotes)).toBeNull();
  expect(agentRepo(d.status().find((a) => a.id === "third"), remotes)).toBe("example/new");
  expect(d.runners.get("first")).toBe(running);
  expect(running.busy).toBe(true);
  hold.resolve();
  await running.whenIdle();

  write(base + app + 'deny_models = ["sonnet"]\n');
  const pending = await chat("/reload-config");
  expect(pending).toContain("projects.app.deny_models");
  expect(pending).toContain("projects.other");
  expect(d.config.workspace.projects.app).toMatchObject({ deny_models: [], folder: "two" });
  expect(d.config.workspace.projects.other).toBeDefined();
  expect(await chat("/restart")).toContain("Restore projects.other");
  expect(d.idleForUpdate((await loadConfig(dir)).workspace.projects)).toBe(false);
  expect(agents.inputs(ORCH).join("\n")).not.toMatch(/\/(reload|restart)/);
});

test("reload and restart cannot redirect an existing numeric PR approval", async () => {
  const writes: string[] = [];
  const { dir, d, write, chat } = await start({
    exec: async (cmd, cwd) => {
      if (cmd[0] === "gh" && cmd[2] === "comment") writes.push(cwd);
      return { code: 0, out: "false", err: "" };
    },
  });
  d.userInput(ORCH, "lgtm 7");
  write(base + app.replace("one", "two"));
  expect(await chat("/reload")).toContain("outstanding PR approval");
  expect(await chat("/restart")).toContain("outstanding PR approval");
  await d.host.lgtm({ project: "app", pr: 7 });
  expect(writes).toEqual([join(dir, "one")]);
  expect(await chat("/reload")).toContain("Configuration matches disk");
  expect(await d.host.prApproved(7)).toBe(false);
});

test("automatic handoff cannot redirect a numeric approval after a live reload", async () => {
  const { dir, d, write, chat } = await start();
  write(base + app.replace("one", "two"));
  expect(await chat("/reload")).toContain("Configuration matches disk");
  d.userInput(ORCH, "lgtm 7");
  await d.runners.get(ORCH)!.whenIdle();
  write(base + app);
  const disk = await loadConfig(dir);
  expect(d.idleForUpdate()).toBe(true);
  expect(d.idleForUpdate(disk.workspace.projects)).toBe(false);
  expect(d.idleForUpdate(d.config.workspace.projects)).toBe(true);
});

test("a project needs candidates on disk and in the active router", async () => {
  const { d, chat, write } = await start();
  const blocked = base + app + other + 'deny_models = ["sonnet", "sol"]\n';
  write(blocked);
  expect(await chat("/reload")).toContain("Reload failed");
  write(blocked + '[models.chains]\nbuild=["astra"]\nquick=["astra"]\nscan=["astra"]\ndocs=["astra"]\norchestrator=["astra"]\n');
  const message = await chat("/reload");
  expect(message).toContain("restart required");
  expect(message).toContain("projects.other");
  expect(message).toContain("models.chains.build");
  expect(d.config.workspace.projects.other).toBeUndefined();
});

test("missing and malformed script tool schemas cannot bring down the running daemon", async () => {
  const { d, dir, chat, write, launches } = await start();
  for (const data of [undefined, "{", '{"type":"object","properties":{"x":{"type":"bad"}}}', '{"type":"object"}']) {
    const name = data === '{"type":"object"}' ? "task_start" : "test";
    write(base + app + other + `[[tools]]\nname="${name}"\nrole="orchestrator"\ncommand=["bun"]\ninput="schema.json"\n`);
    if (data) writeFileSync(join(dir, "schema.json"), data);
    expect(await chat("/reload")).toContain("Reload failed");
    expect(await chat("/restart")).toContain("Cannot restart");
    expect(d.config.workspace.projects.other).toBeUndefined();
    expect(launches).toEqual([]);
  }
});

test("preflight checks prompts and the persisted route that a replacement would use", async () => {
  const { dir, d, write, chat, launches } = await start();
  new FileState(statePath(dir)).save({ route: "opencode-go", requests: {} });
  for (const config of [
    base + '[phone]\nenabled=true\nrp_id="example.com"\napp_origins=["android:apk-key-hash:example"]\n',
    base.replace("AGENTS.md", "."),
    base.replace("[web]", 'prompts_dir="../invalid"\n[web]'),
    base.replace('"anthropic"', '"anthropic", "openrouter"') +
      '[open_weights]\nroute="openrouter"\n[models.chains]\norchestrator=["deepseek-v4-pro"]\n',
  ]) {
    write(config + app + other);
    expect(await chat("/reload")).toContain("Reload failed");
    expect(await chat("/restart")).toContain("Cannot restart");
    expect(d.config.workspace.projects.other).toBeUndefined();
  }
  expect(launches).toEqual([]);
});

test("intake keeps a removed project's mappings across polls until it is registered again", async () => {
  let repo = "original";
  const { dir, d, write, chat } = await start({
    exec: async () => ({ code: 0, out: `https://github.com/example/${repo}.git`, err: "" }),
  });
  const plain = app.replace("umbrella = true", "");
  write(base + plain);
  expect(await chat("/reload")).toContain("Configuration matches disk");
  renameSync(join(dir, "one"), join(dir, "gone"));
  write(base + other);
  const message = await chat("/reload");
  expect(message).toContain("Active projects: other, app");
  expect(message).toContain("restart required: projects.app");
  await d.intake.refresh();
  expect(d.intake.projects).toEqual([{ name: "other", repos: [] }, { name: "app", repos: ["example/original"] }]);
  renameSync(join(dir, "gone"), join(dir, "one"));
  repo = "returned";
  write(base + other + plain);
  expect(await chat("/reload")).toContain("Configuration matches disk");
  await d.intake.refresh();
  expect(d.intake.projects[1]?.repos).toEqual(["example/returned"]);
  write(base + other);
  expect(await chat("/reload")).toContain("restart required: projects.app");
  repo = "different";
  await d.intake.refresh();
  expect(d.intake.projects[1]?.repos).toEqual(["example/returned"]);
});

test("chat restart waits for task registration and blocks new launches during shutdown", async () => {
  const opening = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  const { d, chat, launches } = await start({
    herd: {
      openPane: () => { opening.resolve(); return finish.promise; },
      closePane: async () => {},
    },
  });
  const task = { project: "app", id: "worker", brief: "Inspect." };
  const launch = d.host.taskStart(task);
  await opening.promise;
  try {
    expect(d.tasks.has("worker")).toBe(true);
    expect(d.runners.has("worker")).toBe(false);
    expect(d.idleForUpdate()).toBe(false);
    expect(await chat("/restart")).toContain("while a task is starting");
    expect(launches).toEqual([]);
  } finally {
    finish.resolve("pane");
  }
  await launch;
  await d.runners.get("worker")!.whenIdle();
  await d.runners.get(ORCH)!.whenIdle();
  expect(await chat("/restart")).toContain("Restarting");
  expect(await d.host.taskStart({ ...task, id: "late" })).toContain("stopping");
  expect(d.tasks.has("late")).toBe(false);
  await d.stopped;
});

test("restart waits for task_close to update the queue and refuses new closes during shutdown", async () => {
  const closing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { d, chat, launches } = await start({
    herd: {
      openPane: async () => "pane",
      closePane: () => { closing.resolve(); return finish.promise; },
    },
  });
  const item = d.queue.add({ project: "app", title: "Test" }, "user");
  for (const id of ["worker", "other"]) {
    await d.host.taskStart({ project: "app", id, brief: "Inspect.", queue: id === "worker" ? item.id : undefined });
    await d.runners.get(id)!.whenIdle();
  }
  await d.runners.get(ORCH)!.whenIdle();
  const close = d.host.taskClose({ id: "worker" });
  await closing.promise;
  try {
    expect(d.runners.has("worker")).toBe(false);
    expect(d.queue.get(item.id)?.state).toBe("working");
    expect(d.idleForUpdate()).toBe(false);
    expect(await chat("/restart")).toContain("while a task is closing");
    expect(launches).toEqual([]);
  } finally {
    finish.resolve();
    await close;
  }
  expect(d.queue.get(item.id)?.state).toBe("next");
  expect(await d.userInput(ORCH, "/restart")).toContain("Restarting");
  expect(await d.host.taskClose({ id: "other" })).toContain("stopping");
  expect(d.tasks.has("other")).toBe(true);
  await d.stopped;
});

test("replies after restart dispatch cannot approve actions or consume an open ask", async () => {
  const { d, agents } = await start();
  agents.brains[ORCH] = async (t) => {
    await t.call("ask_user", { question: "Proceed?" });
  };
  d.userInput(ORCH, "ask");
  await d.runners.get(ORCH)!.whenIdle();
  const question = d.questions()[0]!;
  expect(await d.userInput(ORCH, "/restart")).toContain("Restarting");
  for (const answer of ["lgtm 7", "restart", "yes"]) {
    expect(() => d.userReply(question.id, answer)).toThrow("Reply was not sent");
    expect(d.approvedPrs.size).toBe(0);
    expect(d.restartApproved).toBe(false);
    expect(d.questions()).toEqual([question]);
  }
  await d.stopped;
  expect(agents.inputs(ORCH)).toEqual(["ask"]);
});

for (const phase of ["dispatch", "stop"]) {
  test(`an accepted reply survives restart when summarization finishes after ${phase}`, async () => {
    const { d, agents } = await start();
    const summarizing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const summary = spyOn(ModelSummarizer.prototype, "ensure").mockImplementationOnce(async () => {
      summarizing.resolve();
      await finish.promise;
      return undefined;
    });
    agents.brains[ORCH] = async (t) => {
      if (t.input === "ask") await t.call("ask_user", { question: "Which project?" });
    };
    try {
      d.userInput(ORCH, "ask");
      await summarizing.promise;
      d.userReply(d.questions()[0]!.id, "project-blue");
      expect(d.bus.pendingCount(ORCH)).toBe(1);
      expect(await d.userInput(ORCH, "/restart")).toContain("Restarting");
      if (phase === "stop") void d.stop();
    } finally {
      finish.resolve();
      summary.mockRestore();
    }
    await d.stopped;
    expect(agents.inputs(ORCH)).toEqual(["ask"]);
    const restored = new Daemon(d.opts);
    await restored.start();
    try {
      await restored.runners.get(ORCH)!.whenIdle();
      expect(restored.questions()).toEqual([]);
      expect(agents.inputs(ORCH)).toHaveLength(2);
      expect(agents.inputs(ORCH)[1]?.match(/project-blue/g)).toHaveLength(1);
    } finally {
      await restored.stop();
    }
  });
}

test("planning actions during restart cannot change the saved plan or queue a new instruction", async () => {
  const { d, agents } = await start();
  const active = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  agents.brains[ORCH] = async (t) => {
    t.signal.addEventListener("abort", () => finish.resolve());
    active.resolve();
    await finish.promise;
  };
  d.planStart("Test plan", undefined, "user");
  await active.promise;
  const plan = structuredClone(d.planning);
  try {
    expect(await d.userInput(ORCH, "/restart")).toContain("Restarting");
    expect(() => d.planDone(true, "user")).toThrow("stopping");
    expect(() => d.planStart("Another plan")).toThrow("stopping");
    expect(d.planning).toEqual(plan);
    expect(d.runners.get(ORCH)!.pending).toBe(0);
  } finally {
    finish.resolve();
  }
  await d.stopped;
  const restored = new Daemon(d.opts);
  await restored.start();
  try {
    expect(restored.planning).toEqual(plan);
  } finally {
    await restored.stop();
  }
});

test("input is protected between dequeue and a slow backend start", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const agents = new FakeAgents({});
  const { d, chat, launches } = await start({
    backend: (...args) => {
      const backend = agents.factory(...args);
      const startBackend = backend.start.bind(backend);
      backend.start = async (options) => {
        started.resolve();
        await finish.promise;
        return startBackend(options);
      };
      return backend;
    },
  });
  d.userInput(ORCH, "first");
  await started.promise;
  try {
    expect(d.runners.get(ORCH)!.pending).toBe(0);
    expect(await chat("/restart")).toContain("queued input");
    expect(launches).toEqual([]);
  } finally {
    finish.resolve();
  }
  await d.runners.get(ORCH)!.whenIdle();
  expect(agents.inputs(ORCH)).toEqual(["first"]);
});

test("discovery failure leaves both project registries and cached intake untouched", async () => {
  let fail = false;
  const { d, write, chat } = await start({
    exec: async () => {
      if (fail) throw new Error("failed lookup");
      return { code: 0, out: "https://github.com/example/app.git", err: "" };
    },
  });
  const plain = app.replace("umbrella = true", "");
  write(base + plain);
  expect(await chat("/reload")).toContain("Configuration matches disk");
  expect(d.intake.projects[0]?.repos).toEqual(["example/app"]);
  const registry = d.config.workspace.projects;
  const repos = d.intake.projects;
  const intake = d.intake.state;
  fail = true;
  write(base + plain + other);
  expect(await chat("/reload")).toContain("Reload failed");
  expect(d.config.workspace.projects).toBe(registry);
  expect(d.intake.projects).toBe(repos);
  expect(d.intake.state).toBe(intake);
});

test("chat restart refuses to discard input queued behind an active turn", async () => {
  const { d, chat, agents, launches } = await start();
  const hold = Promise.withResolvers<void>();
  agents.brains[ORCH] = async (t) => {
    t.signal.addEventListener("abort", () => hold.resolve());
    if (t.n === 1) await hold.promise;
  };
  d.userInput(ORCH, "first");
  await until(() => agents.inputs(ORCH).length === 1);
  d.userInput(ORCH, "second");
  expect(await chat("/restart")).toContain("queued input");
  expect(launches).toEqual([]);
  hold.resolve();
  await d.runners.get(ORCH)!.whenIdle();
  expect(agents.inputs(ORCH)).toEqual(["first", "second"]);
});

test("reload follows disk order for overlapping repository mappings", async () => {
  const { d, write, chat } = await start({ exec: async () => ({ code: 0, out: "https://github.com/example/shared.git", err: "" }) });
  const a = app.replace("umbrella = true", "");
  const b = other.replace("umbrella = true", "");
  write(base + b + a);
  expect(await chat("/reload")).toContain("Active projects: other, app");
  expect(d.intake.projects[0]).toEqual({ name: "other", repos: ["example/shared"] });
  write(base + a + b);
  expect(await chat("/reload")).toContain("Reloaded project order");
  expect(d.intake.projects[0]?.name).toBe("app");
});

test("a second reload cannot publish over a registry that is still being prepared", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { d, write, chat } = await start({
    exec: async () => {
      started.resolve();
      await finish.promise;
      return { code: 0, out: "https://github.com/example/new.git", err: "" };
    },
  });
  write(base + app + '[projects.new]\nfolder = "two"\n');
  const first = chat("/reload");
  await started.promise;
  expect(d.config.workspace.projects.new).toBeUndefined();
  expect(d.idleForUpdate()).toBe(false);
  expect(await d.userInput(ORCH, "/reload")).toContain("already in progress");
  finish.resolve();
  expect(await first).toContain("Active projects: app, new");
  expect(d.idleForUpdate()).toBe(true);
  expect(d.intake.projects.at(-1)).toEqual({ name: "new", repos: ["example/new"] });
});

test("failed validation changes nothing and never sends TOML values to chat", async () => {
  const { d, chat, write, launches } = await start();
  const active = d.config.workspace.projects;
  const repos = d.intake.projects;
  for (const invalid of ["private-marker = [", base + other + 'deny_models = ["private-marker"]', base + other.replace("two", "private-marker")]) {
    write(invalid);
    const response = await chat("/reload");
    expect(response).toContain("Active configuration unchanged");
    expect(response).not.toContain("private-marker");
    expect(d.config.workspace.projects).toBe(active);
    expect(d.intake.projects).toBe(repos);
  }
  write("bad = [");
  expect(await chat("/restart")).toContain("Cannot restart");
  expect(launches).toEqual([]);
  write(base + app + other);
  expect(await chat("/reload")).toContain("Configuration matches disk");
});

test("only owner chat dispatches restart. An ask reply is text and commands never authorize the tool", async () => {
  const { d, c, chat, dir, launches, agents } = await start();
  const bad = await connect(d.socketPath);
  bad.send({ type: "input", agent: ORCH, text: "/restart" });
  expect(await bad.wait((m) => m.type === "error")).toMatchObject({ re: "hello" });
  agents.brains[ORCH] = async (t) => {
    if (t.input === "ask") await t.call("ask_user", { question: "Which command?" });
  };
  d.userInput(ORCH, "ask");
  await until(() => !!d.questions().length);
  c.send({ type: "user_reply", re: d.questions()[0]!.id, text: "/restart" });
  await until(() => !d.questions().length);
  await d.runners.get(ORCH)!.whenIdle();
  expect(launches).toEqual([]);
  expect(d.restartApproved).toBe(false);
  d.userInput(ORCH, "ask");
  await d.runners.get(ORCH)!.whenIdle();
  d.userReply(d.questions()[0]!.id, "restart");
  await d.runners.get(ORCH)!.whenIdle();
  expect(d.restartApproved).toBe(true);
  expect(launches).toEqual([]);
  const turns = agents.inputs(ORCH);
  expect(await chat("/restart")).toContain("Restarting");
  expect(launches).toEqual([daemonCommand(dir, true)]);
  await expect(d.host.restartDaemon()).rejects.toThrow("has not said");
  await d.stopped;
  expect(agents.inputs(ORCH)).toEqual(turns);
});

test("managed service returns its restart instructions without launching a replacement", async () => {
  const { d, chat, launches } = await start({ cgroup: "0::/system.slice/kmalu.demo.service" });
  d.restartApproved = true;
  expect(await chat("/restart")).toContain("systemctl restart kmalu.demo.service");
  expect(d.restartApproved).toBe(false);
  expect(launches).toEqual([]);
});
