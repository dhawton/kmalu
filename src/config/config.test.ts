import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultsRaw, makeConfig } from "../testing/config";
import { ConfigError, deepMerge, loadConfig, parseConfig } from ".";

const problems = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  throw new Error("expected a ConfigError");
};

describe("config", () => {
  test("the example workspace loads", async () => {
    const c = await loadConfig(join(import.meta.dir, "..", "..", "examples"));
    expect(c.workspace.name).toBe("example");
    expect(c.workspace.projects["client-a"]!.deny_models).toEqual(["grok-4.7"]);
    expect(c.workspace.projects.app!.read_only).toBe(false);
    expect(c.workspace.tools[0]!.command).toEqual(["bun", "tools/morning-report.ts"]);
    expect(c.models.chains.ui).toEqual(["astra", "sonnet"]);
  });

  test("[workers] go defaults on and accepts only a boolean", () => {
    const config = (workers?: object) => makeConfig({ providers: ["openai"], workers }).workspace.workers;
    expect(config().go).toBe(true);
    expect(config({ hosts: ["example.org"] }).go).toBe(true);
    expect(config({ go: false }).go).toBe(false);
    expect(problems(() => config({ go: "off" })).join("\n")).toContain("workers.go");
  });

  test("[[intake]]: default none; a query and an optional known project", () => {
    expect(makeConfig({ providers: ["openai"] }).workspace.intake).toEqual([]);
    const c = makeConfig({ providers: ["openai"], projects: { demo: { folder: "/tmp" } }, intake: [{ query: "is:pr is:open author:@me" }, { query: "is:issue", project: "demo" }] });
    expect(c.workspace.intake).toEqual([{ query: "is:pr is:open author:@me" }, { query: "is:issue", project: "demo" }]);
    expect(problems(() => makeConfig({ providers: ["openai"], intake: [{ query: "x", project: "nope" }] }))).toEqual(['kmalu.toml: intake.0.project: unknown project "nope"']);
    expect(problems(() => makeConfig({ providers: ["openai"], intake: [{ query: " " }] })).join("\n")).toContain("intake.0.query");
    expect(problems(() => makeConfig({ providers: ["openai"], intake: [{ query: "x", repo: "y" }] })).join("\n")).toContain("intake.0");
  });

  test("[orchestrator] access defaults to tools, accepts full and rejects anything else", () => {
    expect(makeConfig({ providers: ["openai"] }).workspace.orchestrator).toEqual({ access: "tools", connectors: false, plans: "plans" });
    expect(makeConfig({ providers: ["openai"], orchestrator: {} }).workspace.orchestrator.access).toBe("tools");
    expect(makeConfig({ providers: ["openai"], orchestrator: { access: "full" } }).workspace.orchestrator.access).toBe("full");
    expect(problems(() => makeConfig({ providers: ["openai"], orchestrator: { access: "root" } })).join("\n")).toContain("orchestrator.access");
    expect(makeConfig({ providers: ["openai"], orchestrator: { access: "full", connectors: true } }).workspace.orchestrator.connectors).toBe(true);
    expect(problems(() => makeConfig({ providers: ["openai"], orchestrator: { connectors: true } })).join("\n")).toContain('connectors = true needs access = "full"');
    expect(problems(() => makeConfig({ providers: ["openai"], orchestrator: { acess: "full" } })).length).toBeGreaterThan(0);
  });

  test("defaults have every chain and no Google models", () => {
    const c = makeConfig({ providers: ["openai"] });
    for (const chain of Object.values(c.models.chains)) expect(chain.length).toBeGreaterThan(0);
    const all = JSON.stringify(c.models.roster).toLowerCase();
    expect(all).not.toContain("gemini");
    expect(all).not.toContain("google");
    expect(c.models.opencode_go.grok_requests_per_5h).toBe(169);
  });

  test("[models] overrides: chains replace, roster entries merge", () => {
    const c = makeConfig({
      providers: ["openai", "anthropic"],
      models: { chains: { ui: ["sonnet"] }, roster: { sonnet: { effort: "high" } }, cooldown_minutes: 5 },
    });
    expect(c.models.chains.ui).toEqual(["sonnet"]);
    expect(c.models.chains.build[0]).toBe("sonnet");
    expect(c.models.roster.sonnet!.effort).toBe("high");
    expect(c.models.roster.sonnet!.model).toBe("claude-sonnet-5-5");
    expect(c.models.cooldown_minutes).toBe(5);
  });

  test("errors name the key path", () => {
    expect(problems(() => makeConfig({ providers: ["openai"], projects: { x: {} } }))).toEqual([
      expect.stringMatching(/^kmalu\.toml: projects\.x\.folder: /),
    ]);
    expect(problems(() => makeConfig({ providers: ["google"] }))[0]).toMatch(/^kmalu\.toml: providers\.0: /);
    expect(problems(() => makeConfig({ providers: ["openai"], guards: { outward: "ask" } }))[0]).toMatch(/guards.*outward/);
    expect(problems(() => makeConfig({ providers: ["openai"], tools: [{ name: "t", role: "boss", command: ["x"], input: "s" }] }))[0]).toMatch(
      /^kmalu\.toml: tools\.0\.role: /,
    );
  });

  test("merged model errors point into models", () => {
    const p = problems(() => makeConfig({ providers: ["openai"], models: { roster: { sonnet: { backend: "agy" } } } }));
    expect(p[0]).toMatch(/models\.roster\.sonnet\.backend: /);
  });

  test("unknown models in chains and deny lists are errors", () => {
    expect(problems(() => makeConfig({ providers: ["openai"], models: { chains: { ui: ["nope"] } } }))).toEqual([
      'kmalu.toml: models.chains.ui.0: unknown model "nope"',
    ]);
    expect(problems(() => makeConfig({ providers: ["openai"], projects: { a: { folder: "/", deny_models: ["grok"] } } }))).toEqual([
      'kmalu.toml: projects.a.deny_models.0: unknown model "grok"',
    ]);
  });

  test("open_weights project overrides must name a project; tool names are unique", () => {
    expect(problems(() => makeConfig({ providers: ["openai"], open_weights: { route: "openrouter", projects: { zz: "opencode-go" } } }))).toEqual([
      "kmalu.toml: open_weights.projects.zz: unknown project",
    ]);
    const tool = { name: "t", role: "worker", command: ["bun"], input: "s.json" };
    expect(problems(() => makeConfig({ providers: ["openai"], tools: [tool, tool] }))).toEqual(['kmalu.toml: tools.1.name: "t" is used twice']);
  });

  test("a roster entry needs provider + model or routes", () => {
    const p = problems(() => makeConfig({ providers: ["openai"], models: { roster: { x: { name: "X", backend: "codex" } } } }));
    expect(p[0]).toMatch(/models\.roster\.x: give provider \+ model, or routes/);
  });

  test("TOML syntax errors and missing files are clear", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kmalu-cfg-"));
    await expect(loadConfig(dir)).rejects.toThrow(/kmalu\.toml: file not found/);
    writeFileSync(join(dir, "kmalu.toml"), "name = \n");
    await expect(loadConfig(dir)).rejects.toThrow(/kmalu\.toml: TOML syntax error/);
  });

  test("deepMerge", () => {
    expect(deepMerge({ a: { b: 1, c: [1] } }, { a: { c: [2], d: 3 } })).toEqual({ a: { b: 1, c: [2], d: 3 } });
    expect(parseConfig("/x", { name: "n", prompt: "p", providers: ["openai"] }, defaultsRaw).dir).toBe("/x");
  });
});
