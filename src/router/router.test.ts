import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendEvent, FailReason, ModelSpec } from "../backend/types";
import { CHAIN_NAMES, type ChainName, type Config } from "../config";
import { FakeBackend } from "../backend/fake";
import { openProfile, workOnly } from "../testing/config";
import { FileState, MemoryState, Router, type SwitchRecord } from ".";
import { brief } from "./router";

const MIN = 60_000;

function clock(start = Date.parse("2026-12-23T10:00:00Z")) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const err = (reason: FailReason, extra: Partial<Extract<BackendEvent, { type: "error" }>> = {}): BackendEvent => ({
  type: "error",
  reason,
  message: reason,
  ...extra,
});

/**
 * The daemon's loop in small: at the turn edge ask the router for a model, run one turn on that
 * model's fake backend, and report errors back. Returns the model used and the notices.
 */
async function turn(router: Router, agent: string, script: (spec: ModelSpec) => readonly BackendEvent[] = () => []) {
  const notices: SwitchRecord[] = [];
  const plan = router.beforeTurn(agent);
  if (plan.notice) notices.push(plan.notice);
  if (!plan.ok) return { spec: undefined, notices };
  const backend = new FakeBackend(plan.candidate.spec, [script(plan.candidate.spec)]);
  await backend.start({ role: "worker", cwd: "/tmp", systemPrompt: "", mcpServers: [] });
  router.recordRequest(agent);
  for await (const e of backend.send("go")) {
    if (e.type === "error") notices.push(...router.fail(agent, e));
  }
  return { spec: plan.candidate.spec, notices };
}

/** Keep failing whatever model the agent gets; return every model it was given. */
async function drain(router: Router, agent: string, reason: FailReason = "quota") {
  const seen: ModelSpec[] = [];
  for (let i = 0; i < 20; i++) {
    const { spec } = await turn(router, agent, () => [err(reason)]);
    if (!spec) break;
    seen.push(spec);
  }
  return seen;
}

describe("router: filters", () => {
  test("a work profile (openai + anthropic only) never gets an opencode model", async () => {
    const config = workOnly();
    for (const chain of CHAIN_NAMES) {
      for (const project of [undefined, "client-b"]) {
        const router = new Router(config);
        router.assign("w", { chain, project });
        const seen = await drain(router, "w");
        expect(seen.length).toBeGreaterThan(0);
        for (const s of seen) {
          expect(["openai", "anthropic"]).toContain(s.provider);
          expect(s.backend).not.toBe("opencode");
        }
      }
    }
  });

  test("the orchestrator chain of a work profile is Sol then Sonnet", () => {
    const r = new Router(workOnly());
    expect(r.candidates({ chain: "orchestrator" }).map((c) => c.spec.key)).toEqual(["sol", "sonnet"]);
    expect(new Router(openProfile()).candidates({ chain: "orchestrator" }).map((c) => c.spec.key)).toEqual(["sol", "deepseek-v4.1-flash", "sonnet"]);
  });

  test('a project with deny_models = ["grok-4.7"] never gets Grok', async () => {
    const config = openProfile();
    for (const chain of CHAIN_NAMES) {
      const router = new Router(config);
      router.assign("w", { chain, project: "client-a" });
      const seen = await drain(router, "w", "rate_limit");
      expect(seen.map((s) => s.key)).not.toContain("grok-4.7");
    }
    // ...while another project of the same profile does get it.
    const router = new Router(config);
    router.assign("w", { chain: "build", project: "app" });
    expect((await drain(router, "w")).map((s) => s.key)).toContain("grok-4.7");
  });

  test("open-weights models use the route; Grok always goes through OpenCode Go", () => {
    const r = new Router(openProfile());
    const build = r.candidates({ chain: "build", project: "app" });
    const by = Object.fromEntries(build.map((c) => [c.spec.key, c.spec]));
    expect(by["glm-5.3-flash"]).toMatchObject({ provider: "openrouter", model: "openrouter/z-ai/glm-5.3-flash", auth: { kind: "api_key", env: "OPENROUTER_API_KEY" } });
    expect(by["grok-4.7"]).toMatchObject({ provider: "opencode-go", model: "opencode-go/grok-4.7", effort: "medium", auth: { kind: "login" } });
    expect(by.sonnet).toMatchObject({ provider: "anthropic", backend: "claude", model: "claude-sonnet-5-5", auth: { kind: "login" } });
    expect(r.candidates({ chain: "hard" }).find((c) => c.spec.key === "grok-4.7")!.spec.effort).toBe("xhigh");
  });

  test("--model overrides the chain but keeps the filters", () => {
    const r = new Router(openProfile());
    expect(r.pick({ chain: "build", model: "opus:low" })!.spec).toMatchObject({ key: "opus", effort: "low" });
    expect(r.pick({ chain: "build", project: "client-a", model: "grok-4.7" })).toBeUndefined();
  });
});

describe("router: fallback", () => {
  test("a switch notice says in a few words how the model failed", async () => {
    const c = clock();
    const router = new Router(workOnly(), { now: c.now });
    router.assign("app-feature-x", { chain: "build" });
    await turn(router, "app-feature-x", () => [err("other", { message: "stream disconnected\n before completion: \u001b[31mresponse.failed\u001b[0m" })]);
    const t2 = await turn(router, "app-feature-x");
    expect(t2.notices.map((n) => n.text)).toEqual(["kmalu: app-feature-x Sonnet failed (stream disconnected before completion: response.failed), now Sol"]);
  });

  test("brief keeps one short line and drops words that only repeat the reason", () => {
    expect(brief("rate_limit", "rate_limit")).toBeUndefined();
    expect(brief("  Crashed ", "crash")).toBeUndefined();
    expect(brief(undefined, "other")).toBeUndefined();
    const long = brief("x".repeat(300), "other")!;
    expect(long.length).toBe(120);
    expect(long.endsWith("…")).toBe(true);
  });

  test("a failure switches at the next turn edge with a one-line notice, then cooldown brings back the first model", async () => {
    const c = clock();
    const log: SwitchRecord[] = [];
    const router = new Router(workOnly(), { now: c.now, log: (r) => log.push(r) });
    router.assign("app-feature-x", { chain: "build" });

    const t1 = await turn(router, "app-feature-x", () => [{ type: "text", text: "hi" }, err("rate_limit")]);
    expect(t1.spec!.key).toBe("sonnet");
    expect(t1.notices).toEqual([]);
    // Mid-turn nothing changes: the agent still holds Sonnet until the next turn edge.
    expect(router.current("app-feature-x")!.spec.key).toBe("sonnet");

    const t2 = await turn(router, "app-feature-x");
    expect(t2.spec!.key).toBe("sol");
    expect(t2.notices.map((n) => n.text)).toEqual(["kmalu: app-feature-x Sonnet rate-limited, now Sol"]);

    c.advance(14 * MIN);
    expect((await turn(router, "app-feature-x")).spec!.key).toBe("sol");
    c.advance(1 * MIN + 1);
    const back = await turn(router, "app-feature-x");
    expect(back.spec!.key).toBe("sonnet");
    expect(back.notices[0]!.text).toBe("kmalu: app-feature-x Sol cooldown over, now Sonnet");
    expect(log.map((r) => [r.kind, r.from, r.to, r.reason])).toEqual([
      ["model_switch", "sonnet", "sol", "rate_limit"],
      ["model_switch", "sol", "sonnet", "cooldown_over"],
    ]);
  });

  test("errors the backend retries itself do not switch", async () => {
    const router = new Router(workOnly());
    router.assign("a", { chain: "build" });
    await turn(router, "a", () => [err("rate_limit", { willRetry: true }), { type: "turn_end", stopReason: "done" }]);
    expect((await turn(router, "a")).spec!.key).toBe("sonnet");
  });

  test("a vendor reset time or a long retry-after replaces the default cooldown", async () => {
    const c = clock();
    const router = new Router(workOnly(), { now: c.now });
    router.assign("a", { chain: "build" });
    await turn(router, "a");
    router.fail("a", { reason: "quota", resetsAt: new Date(c.now() + 2 * MIN) });
    expect((await turn(router, "a")).spec!.key).toBe("sol");
    c.advance(2 * MIN + 1);
    expect((await turn(router, "a")).spec!.key).toBe("sonnet");

    router.fail("a", { reason: "rate_limit", retryAfterMs: 60 * MIN });
    c.advance(30 * MIN);
    expect((await turn(router, "a")).spec!.key).toBe("sol");
  });

  test("a login failure cools every model of that provider", async () => {
    const router = new Router(workOnly());
    router.assign("a", { chain: "plan" }); // opus, astra
    await turn(router, "a", () => [err("auth")]);
    router.assign("b", { chain: "build" }); // sonnet (anthropic) → sol
    expect((await turn(router, "b")).spec!.key).toBe("sol");
  });

  test("an unhealthy backend is skipped until it is healthy again", async () => {
    const router = new Router(workOnly());
    const sonnet = { key: "sonnet", provider: "anthropic" as const };
    router.setHealth(sonnet, { ok: false, reason: "auth" });
    router.assign("a", { chain: "docs" });
    expect((await turn(router, "a")).spec!.key).toBe("sol");
    router.setHealth(sonnet, { ok: true });
    const t = await turn(router, "a");
    expect(t.spec!.key).toBe("sonnet");
  });

  test("no model left: a notice and the reasons", async () => {
    const router = new Router(workOnly());
    router.assign("a", { chain: "ui" });
    await turn(router, "a", () => [err("crash")]);
    await turn(router, "a", () => [err("timeout")]);
    const plan = router.beforeTurn("a");
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.notice.text).toBe("kmalu: a Sonnet timed out, no model left");
    expect(plan.why).toEqual(["astra: crashed", "sonnet: timed out"]);
  });

  test("the review chain is fixed: the filters apply, no fallback model is added", () => {
    const r = new Router(workOnly());
    expect(r.candidates({ chain: "review" }).map((c) => c.spec.key)).toEqual(["opus", "sonnet", "astra", "haiku"]);
  });
});

describe("router: content refusals", () => {
  const flagged = "This content was flagged for possible cybersecurity risk.";
  const refuse = (spec: ModelSpec) => (spec.key === "astra" ? [err("content_refused", { message: flagged })] : []);

  test("only that agent moves, with no global cooldown; the notice says it is for this task", async () => {
    const c = clock();
    const log: SwitchRecord[] = [];
    const router = new Router(workOnly(), { now: c.now, log: (r) => log.push(r) });
    router.assign("a", { chain: "ui" }); // astra, sonnet
    router.assign("b", { chain: "ui" });
    expect((await turn(router, "a", refuse)).spec!.key).toBe("astra");
    expect(router.activeCooldowns()).toEqual([]);
    const next = await turn(router, "a");
    expect(next.spec!.key).toBe("sonnet");
    expect(next.notices.map((n) => n.text)).toEqual([`kmalu: a Astra refused the content (${flagged}), now Sonnet for this task`]);
    expect(log.map((r) => r.reason)).toEqual(["content_refused"]);
    // Other agents keep Astra.
    expect((await turn(router, "b")).spec!.key).toBe("astra");
    expect(router.pick({ chain: "ui" })!.spec.key).toBe("astra");
    expect(router.pick({ chain: "ui" }, "a")!.spec.key).toBe("sonnet");
    // It lasts for the task, not for cooldown_minutes.
    c.advance(60 * MIN);
    expect((await turn(router, "a")).spec!.key).toBe("sonnet");
    // A new assignment (planning, escalation) is not a new task.
    router.assign("a", { chain: "ui" }, "route");
    expect((await turn(router, "a")).spec!.key).toBe("sonnet");
    // markFailed (a health check, a backend that did not start) never cools a model for a content refusal.
    router.markFailed({ key: "astra", provider: "openai" }, { reason: "content_refused" });
    expect(router.activeCooldowns()).toEqual([]);
  });

  test("a new prompt clears it only after a done report; a refusal again falls back again", async () => {
    const router = new Router(workOnly());
    router.assign("a", { chain: "ui" });
    await turn(router, "a", refuse);
    expect((await turn(router, "a")).spec!.key).toBe("sonnet");
    // A new prompt in the middle of the task (an answer, a reminder) keeps the block.
    expect(router.newPrompt("a")).toBe(false);
    expect((await turn(router, "a")).spec!.key).toBe("sonnet");

    router.taskDone("a");
    expect(router.newPrompt("a")).toBe(true);
    const back = await turn(router, "a", refuse);
    expect(back.spec!.key).toBe("astra");
    expect(back.notices.map((n) => n.text)).toEqual(["kmalu: a Sonnet task done, now Astra"]);
    const again = await turn(router, "a");
    expect(again.spec!.key).toBe("sonnet");
    expect(again.notices.map((n) => n.text)).toEqual([`kmalu: a Astra refused the content (${flagged}), now Sonnet for this task`]);
    // The done mark was used up: the next prompt keeps the new block.
    expect(router.newPrompt("a")).toBe(false);
    expect((await turn(router, "a")).spec!.key).toBe("sonnet");
  });

  test("a new task clears it, also under the same agent id", async () => {
    const router = new Router(workOnly());
    router.assign("a", { chain: "ui" });
    await turn(router, "a", refuse);
    expect(router.newTask("a")).toBe(true);
    expect((await turn(router, "a")).spec!.key).toBe("astra");

    await turn(router, "a", refuse);
    router.remove("a");
    router.assign("a", { chain: "ui" });
    expect((await turn(router, "a")).spec!.key).toBe("astra");
  });

  test("every model refused: the normal no-model-left path", async () => {
    const router = new Router(workOnly());
    router.assign("a", { chain: "ui" });
    await turn(router, "a", () => [err("content_refused", { message: flagged })]);
    await turn(router, "a", () => [err("content_refused", { message: "Prompt refused" })]);
    const plan = router.beforeTurn("a");
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.notice.text).toBe("kmalu: a Sonnet refused the content (Prompt refused), no model left");
    expect(plan.why).toEqual(["astra: refused the content", "sonnet: refused the content"]);
    expect(router.activeCooldowns()).toEqual([]);
  });

  test("saved refusals come back after a restart", async () => {
    const router = new Router(workOnly());
    router.assign("a", { chain: "ui" });
    expect(router.refusals("a")).toBeUndefined();
    await turn(router, "a", refuse);
    router.taskDone("a");
    const saved = JSON.parse(JSON.stringify(router.refusals("a")));
    expect(saved).toEqual({ targets: { "astra@openai": flagged }, done: true });

    const after = new Router(workOnly());
    after.assign("a", { chain: "ui" });
    after.restoreRefusals("a", saved);
    expect((await turn(after, "a")).spec!.key).toBe("sonnet");
    // The done mark came back too: the follow-up starts on Astra.
    expect(after.newPrompt("a")).toBe(true);
    expect((await turn(after, "a")).spec!.key).toBe("astra");
  });
});

describe("router: planning mode", () => {
  test("the plan chain falls back to the orchestrator chain; the reassignment keeps the model to the turn edge and names the reason", async () => {
    const config = workOnly();
    const router = new Router(config);
    expect(router.candidates({ chain: "plan", fallback: "orchestrator" }).map((c) => [c.spec.key, c.index])).toEqual([
      ...router.candidates({ chain: "plan" }).map((c) => [c.spec.key, c.index]),
      // Models already in the plan chain are not repeated.
      ...router.candidates({ chain: "orchestrator" }).filter((c) => !router.candidates({ chain: "plan" }).some((p) => p.spec.key === c.spec.key && p.spec.effort === c.spec.effort))
        .map((c) => [c.spec.key, c.index + config.models.chains.plan.length]),
    ]);

    router.assign("orch", { chain: "orchestrator" });
    expect((await turn(router, "orch")).spec!.key).toBe("sol");
    router.assign("orch", { chain: "plan", fallback: "orchestrator" }, "planning");
    // Until the turn edge the agent keeps Sol.
    expect(router.current("orch")!.spec.key).toBe("sol");
    const t = await turn(router, "orch");
    expect(t.spec!.key).toBe("opus");
    expect(t.notices.map((n) => n.text)).toEqual(["kmalu: orch Sol planning mode on, now Opus"]);

    // Every plan model out: the orchestrator chain keeps it running.
    for (const c of router.candidates({ chain: "plan" })) router.markFailed(c.spec, { reason: "quota" });
    const out = await turn(router, "orch");
    expect(out.spec!.key).toBe("sol");
    expect(out.notices.map((n) => n.text)).toEqual(["kmalu: orch Opus out of quota, now Sol"]);

    // Back to the orchestrator chain on the same model: no switch, no notice.
    router.assign("orch", { chain: "orchestrator" }, "planning_done");
    const back = await turn(router, "orch");
    expect(back.spec!.key).toBe("sol");
    expect(back.notices).toEqual([]);
  });
});

describe("router: OpenRouter credits (HTTP 402)", () => {
  function setup(dir = mkdtempSync(join(tmpdir(), "kmalu-route-"))) {
    const log: SwitchRecord[] = [];
    const path = join(dir, "router-state.json");
    const make = (config: Config = openProfile()) => new Router(config, { state: new FileState(path), log: (r) => log.push(r) });
    return { make, log, path };
  }

  test("402 moves every project to OpenCode Go, keeps it after a restart, until `route openrouter`", async () => {
    const { make, log } = setup();
    const router = make();
    // Orchestrator chain with Sol cooled down → DeepSeek Flash on OpenRouter.
    router.markFailed({ key: "sol", provider: "openai" }, { reason: "quota" });
    router.assign("orch", { chain: "orchestrator" });
    const t1 = await turn(router, "orch", () => [err("out_of_credits", { message: "HTTP 402" })]);
    expect(t1.spec).toMatchObject({ key: "deepseek-v4.1-flash", provider: "openrouter" });
    expect(t1.notices.map((n) => n.text)).toEqual(['kmalu: route openrouter out of credits, now opencode-go (run "kmalu route openrouter" after adding credits)']);
    expect(router.route("app")).toBe("opencode-go");
    expect(router.route("client-a")).toBe("opencode-go");

    const t2 = await turn(router, "orch");
    expect(t2.spec).toMatchObject({ key: "deepseek-v4.1-flash", provider: "opencode-go", model: "opencode-go/deepseek-v4.1-flash", auth: { kind: "login" } });
    expect(t2.notices[0]!.text).toBe("kmalu: orch DeepSeek V4.1 Flash route changed, now DeepSeek V4.1 Flash");

    // A restart reads the state file.
    const again = make();
    expect(again.route("app")).toBe("opencode-go");
    expect(again.pick({ chain: "docs", project: "app", model: "glm-5.3-flash" })!.spec.provider).toBe("opencode-go");

    // A second 402 does not log a second switch.
    expect(again.markFailed({ key: "glm-5.3-flash", provider: "openrouter" }, { reason: "out_of_credits" })).toEqual([]);

    expect(again.setRoute("openrouter").text).toBe("kmalu: route opencode-go, now openrouter (set by hand)");
    expect(make().route("app")).toBe("openrouter");
    expect(log.map((r) => r.kind)).toEqual(["route_switch", "model_switch", "route_switch"]);
  });

  test("a health check that reports no credits switches the route too", () => {
    const { make } = setup();
    const r = make();
    const recs = r.setHealth({ key: "glm-5.3-flash", provider: "openrouter" }, { ok: false, reason: "out_of_credits" });
    expect(recs).toHaveLength(1);
    expect(r.route()).toBe("opencode-go");
  });

  test("`route opencode-go` forces Go for every project, also those with a per-project override", () => {
    const { make } = setup();
    const config = openProfile();
    config.workspace.open_weights!.projects = { app: "openrouter" };
    const r = make(config);
    expect(r.route("app")).toBe("openrouter");
    r.setRoute("opencode-go");
    expect(make(config).route("app")).toBe("opencode-go");
  });

  test("out of credits on another provider is a normal cooldown", async () => {
    const router = new Router(openProfile());
    router.assign("a", { chain: "build", project: "app" });
    await turn(router, "a", () => [err("out_of_credits")]);
    expect(router.route()).toBe("openrouter");
    expect((await turn(router, "a")).spec!.key).toBe("sol");
  });
});

describe("router: Grok request window", () => {
  const chainWithGrokFirst = (): Config => {
    const c = openProfile();
    c.models.chains.build = ["grok-4.7", "glm-5.3-flash"];
    return c;
  };

  test("Grok is skipped once its rolling 5-hour window is full, and comes back as old requests age out", async () => {
    const c = clock();
    const state = new MemoryState();
    const router = new Router(chainWithGrokFirst(), { now: c.now, state });
    router.assign("a", { chain: "build" as ChainName, project: "app" });
    for (let i = 0; i < 169; i++) {
      const t = await turn(router, "a");
      expect(t.spec!.key).toBe("grok-4.7");
      c.advance(1000);
    }
    const full = await turn(router, "a");
    expect(full.spec!.key).toBe("glm-5.3-flash");
    expect(full.notices[0]!.text).toBe("kmalu: a Grok 4.7 request window full, now GLM-5.3 Flash");
    expect(state.load().requests["grok-4.7"]).toHaveLength(169);

    c.advance(5 * 60 * MIN - 168 * 1000); // the first request leaves the window
    expect((await turn(router, "a")).spec!.key).toBe("grok-4.7");
  });

  test("requests of other models are not counted", async () => {
    const state = new MemoryState();
    const router = new Router(openProfile(), { state });
    router.assign("a", { chain: "build", project: "app" });
    await turn(router, "a");
    expect(state.load().requests).toEqual({});
  });
});
