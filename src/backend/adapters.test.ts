import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { workerPolicy } from "../grants/policy";
import { ClaudeBackend, claudeLimits } from "./claude";
import { CodexBackend, codexLimits, failure as codexFailure } from "./codex";
import { OpencodeBackend } from "./opencode";
import { FakeBackend } from "./fake";
import { goBuildCache, WORKER_HOSTS, type WorkerAccess } from "./process";
import type { Backend, BackendEvent, ModelSpec, SessionOptions } from "./types";

const cwd = mkdtempSync(join(tmpdir(), "backend-"));
afterAll(() => rmSync(cwd, { force: true, recursive: true }));
for (const binary of ["codex", "claude", "opencode"]) symlinkSync(import.meta.dir + "/fixtures/cli.ts", join(cwd, binary));
const opts: SessionOptions = {
  role: "orchestrator", cwd, systemPrompt: "test", mcpServers: [{ name: "test", command: ["bun", "test.ts"] }],
  env: { PATH: cwd + ":" + dirname(process.execPath) },
};
const spec: ModelSpec = { backend: "codex", key: "test", model: "model", provider: "openai", auth: { kind: "login" } };
const claude: ModelSpec = { ...spec, backend: "claude", provider: "anthropic" };
const go: ModelSpec = { ...spec, backend: "opencode", provider: "opencode-go", model: "opencode-go/model" };
const router: ModelSpec = { ...go, provider: "openrouter", model: "openrouter/test/model" };
const collect = (b: Backend, input: string) => Array.fromAsync(b.send(input));

test("Codex declines edits and commands, reports each once and defers retries", async () => {
  const b = new CodexBackend(spec);
  try {
    await b.start(opts);
    const events = await collect(b, "edit");
    expect(events.map(e => e.type)).toEqual(["tool_call", "tool_result", "tool_call", "tool_result", "turn_end"]);
    expect(events[1]).toMatchObject({ id: "fileChange", isError: true });
    expect(events[3]).toMatchObject({ id: "commandExecution", isError: true });
    for (const [code, reason] of Object.entries({
      unauthorized: "auth", rateLimitExceeded: "rate_limit", usageLimitExceeded: "quota", spendLimitExceeded: "quota",
      serverOverloaded: "rate_limit", httpConnectionFailed: "crash", responseStreamDisconnected: "crash",
      cyberPolicy: "content_refused", bioPolicy: "content_refused",
    })) {
      const turn = await collect(b, code);
      expect(turn).toHaveLength(2);
      expect(turn[0]).toMatchObject({ reason: "rate_limit", willRetry: true });
      expect(turn[1]).toMatchObject({ type: "error", reason });
    }
    expect(await b.health()).toEqual({ ok: false, reason: "quota", resetsAt: new Date(2000000000000) });
    expect(await collect(b, "flagged")).toMatchObject([{ type: "error", reason: "content_refused",
      message: "This content was flagged for possible cybersecurity risk." }]);
    expect(await collect(b, "crash")).toMatchObject([{ type: "error", reason: "crash" }]);
  } finally { await b.stop(); }
});

test("Codex: the plan is a tool call, and a turn keeps the plan's own limit windows", async () => {
  const b = new CodexBackend(spec);
  try {
    await b.start(opts);
    const events = await collect(b, "plan");
    expect(events.map(e => e.type)).toEqual(["tool_call", "tool_result", "turn_end"]);
    expect(events[0]).toMatchObject({ name: "update_plan", input: { plan: [{ step: "Read", status: "completed" }, { step: "Write", status: "inProgress" }] } });
    const week = { name: "week", minutes: 10080, usedPercent: 18, resetsAt: "2033-05-18T03:33:20.000Z" };
    expect(b.limits()).toEqual([week]);
    await collect(b, "usage");
    expect(b.limits()).toEqual([]);
    expect(codexLimits({ primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: null }, secondary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 2000000000 } }))
      .toEqual([{ name: "5h", minutes: 300, usedPercent: 3 }, week]);
    for (const none of [undefined, {}, { primary: { usedPercent: 3 } }]) expect(codexLimits(none)).toEqual([]);
  } finally { await b.stop(); }
});

test("Claude: a turn keeps the limit windows of its rate_limit_event", async () => {
  const b = new ClaudeBackend(claude);
  try {
    await b.start(opts);
    await collect(b, "limits");
    expect(b.limits()).toEqual([
      { name: "5h", minutes: 300, usedPercent: 12.5, resetsAt: "2030-03-17T17:46:40.000Z" },
      { name: "week", minutes: 10080, usedPercent: 1, resetsAt: "2033-05-18T03:33:20.000Z" },
    ]);
    await collect(b, "ok");
    expect(b.limits()).toEqual([]);
  } finally { await b.stop(); }
  // A rejected request names the window that is used up.
  expect(claudeLimits({ status: "rejected", rateLimitType: "five_hour", resetsAt: 2000000000, unifiedWindows: { five_hour: { utilization: 0.99, resetsAt: 2000000000 }, new_kind: { utilization: 0.5 } } }))
    .toEqual([{ name: "5h", minutes: 300, usedPercent: 100, resetsAt: "2033-05-18T03:33:20.000Z" }, { name: "new_kind", usedPercent: 50 }]);
  for (const none of [undefined, { status: "allowed" }, { status: "rejected" }, { status: "rejected", rateLimitType: "overage" }]) expect(claudeLimits(none)).toEqual([]);
});

test("Codex content refusals: the code or the words, and nothing wider", () => {
  const reason = (error: unknown) => codexFailure(error).reason;
  expect(reason({ codexErrorInfo: "cyberPolicy", message: "x" })).toBe("content_refused");
  expect(reason({ data: { codexErrorInfo: "bioPolicy" } })).toBe("content_refused");
  for (const message of [
    "This content was flagged for possible cybersecurity risk.",
    "Request blocked: cyber_policy",
    "Your content has been flagged by our safety system",
  ]) expect(reason({ codexErrorInfo: "other", message })).toBe("content_refused");
  // Other words about risk, flags or policy stay what they were.
  expect(reason({ codexErrorInfo: "badRequest", message: "unknown flag --risk" })).toBe("other");
  expect(reason({ codexErrorInfo: "usageLimitExceeded", message: "usage policy: limit reached" })).toBe("quota");
  expect(reason({ codexErrorInfo: "policyCapacityUnavailable", message: "try again later" })).toBe("other");
});

test("Claude warning, MCP, typed errors and rejected quota window", async () => {
  const b = new ClaudeBackend(claude);
  try {
    await b.start(opts);
    expect((await collect(b, "ok")).map(e => e.type)).toEqual(["warning", "tool_call", "tool_result", "turn_end"]);
    for (const [input, reason] of Object.entries({
      rate_limit: "rate_limit", server_error: "rate_limit", authentication_failed: "auth", billing_error: "out_of_credits", quota: "quota",
    })) expect(await collect(b, input)).toMatchObject([{ type: "error", reason }]);
    expect(await collect(b, "refusal")).toEqual([{ type: "error", reason: "content_refused", message: "category: cyber" }]);
    expect(await b.health()).toMatchObject({ reason: "quota", resetsAt: expect.any(Date) });
  } finally { await b.stop(); }
});

test("Claude permission prompts reach kmalu and the answer goes back", async () => {
  const b = new ClaudeBackend(claude);
  try {
    await b.start(opts);
    for (const allow of [true, false]) {
      const events: BackendEvent[] = [];
      for await (const e of b.send("approve")) {
        events.push(e);
        if (e.type === "permission") b.answerPermission(e.id, allow);
      }
      expect(events.map(e => e.type)).toEqual(["tool_call", "permission", "tool_result", "turn_end"]);
      expect(events[1]).toEqual({ type: "permission", id: "p1", tool: "mcp__mail__reply", input: { body: "hi" },
        reason: "Your organization requires approval for this tool", toolUseId: "t1" });
      expect(events[2]).toMatchObject(allow ? { output: "sent" } : { output: "The user said no.", isError: true });
    }
  } finally { await b.stop(); }
});

test("OpenRouter enforces routing and maps ACP errors", async () => {
  const b = new OpencodeBackend(router);
  try {
    await b.start(opts);
    expect(await collect(b, "402")).toMatchObject([{ reason: "out_of_credits" }]);
    expect(await collect(b, "429")).toMatchObject([{ reason: "rate_limit", retryAfterMs: 5000 }]);
    expect(await collect(b, "503")).toMatchObject([{ reason: "rate_limit" }]);
    expect(await collect(b, "500 The usage limit has been reached")).toMatchObject([{ reason: "quota" }]);
    expect(await collect(b, "Allow models hosted in China")).toMatchObject([{ reason: "refused" }]);
    // ACP stopReason "refusal" is about the prompt, not the region or the account.
    expect(await collect(b, "refusal")).toEqual([{ type: "error", reason: "content_refused", message: "Prompt refused" }]);
    expect((await collect(b, "ok")).map(e => e.type)).toEqual(["tool_call", "tool_result", "turn_end"]);
  } finally { await b.stop(); }
});

for (const [Adapter, model, dest] of [
  [CodexBackend, spec, "OPENAI_API_KEY"], [ClaudeBackend, claude, "ANTHROPIC_API_KEY"],
  [OpencodeBackend, go, "OPENCODE_API_KEY"], [OpencodeBackend, router, "OPENROUTER_API_KEY"],
] as const) {
  test(model.provider + " child env, resume, interrupt and reuse", async () => {
    const b = new Adapter({ ...model, auth: { kind: "api_key", env: "TEST_SOURCE" } });
    try {
      await b.start({ ...opts, resumeId: "saved", env: { ...opts.env, TEST_SOURCE: "fixture", TEST_DEST: dest } });
      for (let i = 0; i < 2; i++) {
        const events = [];
        for await (const e of b.send("wait")) {
          events.push(e);
          if (e.type === "text") await b.interrupt();
        }
        expect(events).toEqual([{ type: "text", text: "start" }, { type: "turn_end", stopReason: "interrupted" }]);
      }
    } finally { await b.stop(); }
  });
}

test("fake stops at a final error and advances to the next script", async () => {
  const b = new FakeBackend(spec, [[{ type: "error", reason: "timeout", message: "timeout" }], []]);
  await b.start(opts);
  expect(await collect(b, "a")).toMatchObject([{ reason: "timeout" }]);
  expect(await collect(b, "b")).toEqual([{ type: "turn_end", stopReason: "done" }]);
});

test("workers keep CLI tools and reviewers have read-only tools", async () => {
  for (const role of ["worker", "reviewer"] as const) {
    for (const b of [new ClaudeBackend(claude), new CodexBackend(spec)]) {
      try {
        await b.start({ ...opts, role, env: { ...opts.env, TEST_ROLE: role } });
        const events = await collect(b, "ok");
        expect(events[0]?.type).toBe(b.spec.backend === "codex" ? "error" : "warning");
        if (b.spec.backend === "codex") expect(events[0]).toMatchObject({ willRetry: true });
      } finally { await b.stop(); }
    }
  }
});

test.skipIf(process.platform !== "darwin")("OpenCode reviewers get the shell inside the read-only sandbox", async () => {
  const b = new OpencodeBackend(go);
  try {
    await b.start({ ...opts, role: "reviewer", env: { ...opts.env, TEST_ROLE: "reviewer" } });
  } finally { await b.stop(); }
});

test("workers may write the git common dir and reach the git host, in every sandbox", async () => {
  const gitDir = mkdtempSync(join(tmpdir(), "gitdir-"));
  const env = { ...opts.env, TEST_ROLE: "worker", TEST_WRITABLE: JSON.stringify([gitDir]) };
  try {
    for (const b of [new ClaudeBackend(claude, { writable: [gitDir] }), new CodexBackend(spec, "workspace-write", { writable: [gitDir] })]) {
      try {
        await b.start({ ...opts, role: "worker", env });
        expect((await collect(b, "ok")).length).toBeGreaterThan(0);
      } finally { await b.stop(); }
    }
    const dropped = new CodexBackend(spec, "workspace-write", { writable: [gitDir] });
    expect(dropped.start({ ...opts, role: "worker", env: { ...env, TEST_DROP: "1" } })).rejects.toThrow("writable folders");
  } finally { rmSync(gitDir, { recursive: true, force: true }); }
});

test("worker sandbox modes: Codex workers run with full access; Claude fenced or off", async () => {
  const { defaultBackend } = await import("../daemon/daemon");
  const env = { ...opts.env, TEST_ROLE: "worker" };
  // Codex worker from the daemon's factory: danger-full-access (its sandbox keeps .git read-only).
  const codex = defaultBackend(spec, "worker", { writable: ["/nowhere"] });
  try {
    await codex.start({ ...opts, role: "worker", env });
  } finally { await codex.stop(); }
  // Codex reviewer from the same factory stays read-only (the fixture checks it).
  const reviewer = defaultBackend(spec, "reviewer", {});
  try {
    await reviewer.start({ ...opts, role: "reviewer", env: { ...opts.env, TEST_ROLE: "reviewer" } });
  } finally { await reviewer.stop(); }
  for (const [access, extra] of <[WorkerAccess, Record<string, string>][]>[
    [{ sandbox: "fenced", hosts: ["registry.example.com"] }, { TEST_HOSTS: JSON.stringify(["registry.example.com"]) }],
    [{ sandbox: "off" }, { TEST_SANDBOX: "off" }],
  ]) {
    const b = new ClaudeBackend(claude, access);
    try {
      await b.start({ ...opts, role: "worker", env: { ...env, ...extra } });
      expect((await collect(b, "ok"))[0]?.type).toBe("warning");
    } finally { await b.stop(); }
  }
});

test("fenced Claude workers isolate Go caches and temps and keep scoped Bash and socket rules", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "go-workspace-")));
  const cacheRoot = join(root, "cache");
  const grants = ["socket:/granted", "write:/extra", "host:extra.example"].map(name => ({ name, issued: 1, expires: 100 }));
  const instances = ["first", "second"];
  const workers = instances.map(instance => new ClaudeBackend(claude,
    workerPolicy({ goCache: { root: cacheRoot, instance, controls: [] } }, grants)));
  const temps: string[] = [];
  try {
    await Promise.all(workers.map(async (b, i) => {
      const goCache = join(cacheRoot, instances[i]!);
      const work = mkdtempSync(join(root, "work-"));
      const file = join(work, "args");
      await b.start({ ...opts, cwd: work, role: "worker", env: {
        ...opts.env, TEST_ROLE: "worker", TEST_ARGV_FILE: file, TEST_GO_CACHE: goCache,
        TEST_WRITABLE: '["/extra"]', TEST_GO_ENV: "1", GOCACHE: "/unwritable", GOTMPDIR: "/host",
        GOMODCACHE: "/unchanged", GOFLAGS: "-v",
      } });
      expect((await collect(b, "ok")).at(-1)?.type).toBe("turn_end");
      const args: string[] = await Bun.file(file).json();
      const { permissions, sandbox } = JSON.parse(args[args.indexOf("--settings") + 1]!);
      expect(permissions.allow).toEqual(["Bash(go build *)", "Bash(go test *)", "Bash(go vet *)",
        "Bash(go list *)", "Bash(go fmt *)", "Bash(gofmt *)"]);
      // Structural check only. The native CLI smoke checks actual prompt behavior.
      const matches = (cmd: string) => cmd.split(/&&|\|\||[;&|\n]/).every(segment =>
        permissions.allow.some((rule: string) => (segment.trim() + " ").startsWith(rule.slice(5, -2))));
      expect(matches("go test -count=1 ./... && go vet ./...")).toBe(true);
      for (const cmd of ["go run .", "go testing", "docker ps", "go test | docker ps", "go build; kubectl get pods",
        "go test && sh", "go test\nrm file", "GOCACHE=/other go test"]) expect(matches(cmd)).toBe(false);
      const temp = sandbox.filesystem.allowWrite[2];
      temps.push(temp);
      expect(statSync(temp).mode & 0o777).toBe(0o700);
      expect(statSync(goCache).mode & 0o777).toBe(0o700);
      expect(sandbox.network).toEqual({
        allowedDomains: [...WORKER_HOSTS, "extra.example"], allowLocalBinding: true,
        allowUnixSockets: [work, ...new Set([temp, realpathSync(temp)]), "/granted"],
      });
      for (const socket of ["/var/run/docker.sock", join(root, "docker.sock"), join(goCache, "other.sock")]) {
        expect(sandbox.network.allowUnixSockets.some((dir: string) => socket.startsWith(dir + "/"))).toBe(false);
      }
    }));
    expect(new Set(temps).size).toBe(2);
    expect(statSync(cacheRoot).mode & 0o777).toBe(0o700);
  } finally {
    await Promise.all(workers.map(b => b.stop()));
    rmSync(root, { recursive: true, force: true });
  }
  for (const temp of temps) expect(existsSync(temp)).toBe(false);
});

test("a symlink cannot turn the Go cache into a grant", async () => {
  const goCache = join(cwd, "redirect");
  symlinkSync(cwd, goCache);
  const b = new ClaudeBackend(claude, { goCache: { root: goCache, instance: "first", controls: [] } });
  try {
    await b.start({ ...opts, role: "worker", env: { ...opts.env, TEST_ROLE: "worker" } });
    const events = await collect(b, "ok");
    expect(events[0]).toMatchObject({ type: "warning", message: expect.stringContaining("private Go cache") });
    expect(events.at(-1)?.type).toBe("turn_end");
  } finally { await b.stop(); }
});

test("the automatic Go cache excludes daemon state aliases and nested socket directories", () => {
  const path = mkdtempSync(join(cwd, "cache-"));
  const alias = join(cwd, ".kmalu");
  symlinkSync(path, alias);
  const socketDir = mkdtempSync(join(path, "socket-"));
  for (const control of [alias, socketDir, cwd]) {
    expect(() => goBuildCache({ root: path, instance: "first", controls: [control] })).toThrow("overlaps kmalu daemon controls");
  }
  symlinkSync(cwd, join(path, "redirect"));
  for (const instance of ["redirect", "../escape"])
    expect(() => goBuildCache({ root: path, instance, controls: [] })).toThrow();
  chmodSync(path, 0o755);
  expect(() => goBuildCache({ root: path, instance: "first", controls: [] })).toThrow("private Go cache");
});

test("stop kills a CLI that ignores stdin EOF", async () => {
  const b = new ClaudeBackend(claude);
  try {
    await b.start({ ...opts, env: { ...opts.env, TEST_STUCK: "1" } });
    const stream = b.send("wait")[Symbol.asyncIterator]();
    expect((await stream.next()).value).toMatchObject({ type: "text" });
    await b.stop();
    expect((await stream.next()).value).toMatchObject({ reason: "crash" });
    expect((await stream.next()).done).toBe(true);
  } finally { await b.stop(); }
}, 6500);

test("read-only workers get the read-only policy in Claude and Codex, even with sandbox off", async () => {
  const { defaultBackend } = await import("../daemon/daemon");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ro-work-")));
  const env = { ...opts.env, TEST_ROLE: "worker", TEST_READ_ONLY: "1", TEST_DENY_WRITE: JSON.stringify([dir]) };
  try {
    for (const access of <WorkerAccess[]>[
      { readOnly: true, writable: [dir + "/.git"] },
      { readOnly: true, sandbox: "off", hosts: ["registry.example.com"] },
    ]) {
      // Claude: no edit tools, sandbox required, no folder granted (the git dir is not granted either).
      const b = new ClaudeBackend(claude, access);
      try {
        await b.start({ ...opts, cwd: dir, role: "worker", env: { ...env, TEST_HOSTS: JSON.stringify(access.hosts ?? []) } });
        expect((await collect(b, "ok"))[0]?.type).toBe("warning");
      } finally { await b.stop(); }
      // Codex: the read-only sandbox, although the daemon's factory asks for full access.
      const c = defaultBackend(spec, "worker", access);
      try {
        await c.start({ ...opts, cwd: dir, role: "worker", env });
      } finally { await c.stop(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("OpenCode read-only worker: no edit tools, and a sandbox that grants no project folder", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ro-work-")));
  try {
    // The fake CLI tries a real write into its working folder under the generated sandbox.
    for (const [access, extra] of <[WorkerAccess, Record<string, string>][]>[
      [{ readOnly: true, writable: [dir] }, { TEST_READ_ONLY: "1" }],
      [{ writable: [dir] }, {}],
    ]) {
      const b = new OpencodeBackend(go, access);
      try {
        await b.start({ ...opts, cwd: dir, role: "worker", env: { ...opts.env, TEST_ROLE: "worker", ...extra } });
      } finally { await b.stop(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the orchestrator in full access runs like an ordinary CLI session, in every backend; tools mode is unchanged", async () => {
  const { defaultBackend: defaultBackend0 } = await import("../daemon/daemon");
  const env = { ...opts.env, TEST_ORCH_FULL: "1" };
  const okay = async (b: Backend, input: string | undefined, o: SessionOptions) => {
    try {
      await b.start(o);
      if (input) expect((await collect(b, input)).some(e => e.type === "error")).toBe(false);
    } finally { await b.stop(); }
  };
  await okay(new ClaudeBackend(claude, { fullAccess: true }), "ok", { ...opts, env });
  await okay(new CodexBackend(spec, "danger-full-access", { fullAccess: true }), undefined, { ...opts, env });
  await okay(new OpencodeBackend(go, { fullAccess: true }), "perm", { ...opts, env });
  // Connectors on: Claude drops --strict-mcp-config, Codex keeps the owner's servers and apps (the fixture asserts it).
  const withConnectors = { ...opts, env: { ...env, TEST_CONNECTORS: "1" } };
  await okay(new ClaudeBackend(claude, { fullAccess: true, connectors: true }), "ok", withConnectors);
  await okay(new CodexBackend(spec, "danger-full-access", { fullAccess: true, connectors: true }), undefined, withConnectors);
  // A worker or reviewer never gets connectors, even with the flag set.
  await okay(defaultBackend0(spec, "reviewer", { fullAccess: true, connectors: true }), undefined, { ...opts, role: "reviewer", env: { ...opts.env, TEST_ROLE: "reviewer" } });
  // Without the flag the same role keeps the tools-only policy (the fixture asserts it) and declines permissions.
  await okay(new ClaudeBackend(claude, {}), "ok", opts);
  await okay(new CodexBackend(spec, "danger-full-access", {}), undefined, opts);
  await okay(new OpencodeBackend(go, {}), "perm", opts);
  // Only the orchestrator reads the flag: a reviewer with it set stays read-only.
  const { defaultBackend } = await import("../daemon/daemon");
  await okay(defaultBackend(spec, "reviewer", { fullAccess: true }), undefined, { ...opts, role: "reviewer", env: { ...opts.env, TEST_ROLE: "reviewer" } });
});

test("grant policies on resume keep Claude fenced except for admin and preserve Codex full access", async () => {
  const { defaultBackend } = await import("../daemon/daemon");
  const extra = realpathSync(mkdtempSync(join(tmpdir(), "grant-")));
  const env = { ...opts.env, TEST_ROLE: "worker" };
  try {
    for (const admin of [false, true]) {
      const names = ["host:extra.example", "write:" + extra, "socket:" + extra, ...(admin ? ["admin"] : [])];
      const access = workerPolicy({ sandbox: "fenced" }, names.map(name => ({ name, issued: 1, expires: 100 })));
      for (const model of [spec, claude]) {
        const backend = defaultBackend(model, "worker", access);
        const checks: Record<string, string> = admin ? { TEST_SANDBOX: "off" } : {
          TEST_HOSTS: JSON.stringify(["extra.example"]), TEST_WRITABLE: JSON.stringify([extra]), TEST_SOCKET: extra,
        };
        try {
          const start = await backend.start({ ...opts, resumeId: "saved", role: "worker", env: { ...env, ...checks } });
          expect(start.sessionId).toBe("saved");
          if (model === claude) expect((await collect(backend, "ok"))[0]?.type).toBe("warning");
        } finally { await backend.stop(); }
      }
    }
  } finally { rmSync(extra, { recursive: true }); }
});

test.skipIf(process.platform !== "darwin")("OpenCode resumes with only the requested writes, admin lifts the sandbox, then it returns", async () => {
  const extra = mkdtempSync(join(tmpdir(), "granted-"));
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  try {
    for (const names of [["write:" + extra], ["admin"], ["host:extra.example", "socket:" + extra], []]) {
      const access = workerPolicy({ sandbox: "off" }, names.map(name => ({ name, issued: 1, expires: 100 })));
      const b = new OpencodeBackend(go, access);
      const probes = { [join(extra, "a")]: names.includes("admin") || names.includes("write:" + extra),
        [join(outside, "b")]: names.includes("admin") };
      try {
        const start = await b.start({ ...opts, resumeId: "saved", role: "worker",
          env: { ...opts.env, TEST_ROLE: "worker", TEST_PROBES: JSON.stringify(probes) } });
        expect(start.sessionId).toBe("saved");
      } finally { await b.stop(); }
    }
  } finally {
    for (const dir of [extra, outside]) rmSync(dir, { recursive: true });
  }
});
