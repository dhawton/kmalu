import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli";

/** A workspace folder with a kmalu.toml, its prompt, a project folder and one tool. */
function workspace(toml: (dir: string) => string) {
  const dir = mkdtempSync(join(tmpdir(), "kmalu-ws-"));
  mkdirSync(join(dir, "tools"));
  mkdirSync(join(dir, "proj"));
  writeFileSync(join(dir, "AGENTS.md"), "# prompt\n");
  writeFileSync(join(dir, "tools", "t.ts"), "console.log('x')\n");
  writeFileSync(join(dir, "tools", "t.schema.json"), '{"type":"object"}');
  writeFileSync(join(dir, "kmalu.toml"), toml(dir));
  return dir;
}

const base = (dir: string, providers: string, extra = "") => `
name = "test"
prompt = "AGENTS.md"
providers = ${providers}
[projects.client-a]
folder = "${join(dir, "proj")}"
deny_models = ["grok-4.7"]
${extra}
[[tools]]
name = "t"
role = "worker"
command = ["bun", "tools/t.ts"]
input = "tools/t.schema.json"
`;

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("kmalu check", () => {
  test.each(["absent/nested", "linked/nested"])("accepts a missing prompts directory at %s", async (promptsDir) => {
    const dir = workspace(() => `name = "test"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\nprompts_dir = "${promptsDir}"\n`);
    mkdirSync(join(dir, "inside"));
    symlinkSync("inside", join(dir, "linked"));
    const r = await cli("check", dir);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
  });

  test.each(["/absolute", "first/../prompts", "linked", "linked/absent", "dangling", "AGENTS.md"])(
    "rejects an invalid prompts directory at %s",
    async (promptsDir) => {
      const dir = workspace(() => `name = "test"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\nprompts_dir = "${promptsDir}"\n`);
      // The shared prefix catches containment checks that compare paths without a separator.
      mkdirSync(`${dir}-outside`);
      symlinkSync(`${dir}-outside`, join(dir, "linked"));
      symlinkSync(`${dir}-outside/missing`, join(dir, "dangling"));
      const r = await cli("check", dir);
      expect(r.code).toBe(1);
      expect(r.err).toContain("prompts_dir:");
    },
  );

  test("shows the orchestrator access: tools by default, full when set", async () => {
    for (const [extra, mode] of [["", "tools"], ["[orchestrator]\naccess = \"tools\"", "tools"], ["[orchestrator]\naccess = \"full\"", "full"]] as const) {
      const dir = workspace((d) => base(d, '["openai", "anthropic"]', extra));
      const r = await cli("check", dir);
      expect(r.code).toBe(0);
      expect(r.out).toContain(`orchestrator access: ${mode}`);
    }
  });

  test("ok, and prints what each chain resolves to per project", async () => {
    const dir = workspace((d) => base(d, '["openai", "anthropic", "openrouter", "opencode-go"]', '[open_weights]\nroute = "openrouter"'));
    const r = await cli("check", dir);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("kmalu check: ok");
    expect(r.out).toMatch(/build\n {2}\(default\) +sonnet:medium → sol:medium → grok-4\.7:medium \(opencode-go\) → glm-5\.3-flash:medium \(openrouter\)/);
    expect(r.out).toMatch(/client-a +sonnet:medium → sol:medium → glm-5\.3-flash:medium \(openrouter\) → deepseek-v4-pro:high \(openrouter\) +\[dropped: grok-4\.7 \(denied for client-a\)\]/);
  });

  test("a work profile's chains contain no opencode model", async () => {
    const dir = workspace((d) => base(d, '["openai", "anthropic"]'));
    const r = await cli("check", dir);
    expect(r.code).toBe(0);
    const chains = r.out.split("\n").filter((l) => l.startsWith("  ")).map((l) => l.split("[dropped")[0]!);
    for (const l of chains) {
      expect(l).not.toContain("grok");
      expect(l).not.toContain("deepseek");
      expect(l).not.toContain("glm");
    }
  });

  test("fails on missing paths, missing tools and chains that filter to empty", async () => {
    const dir = workspace((d) =>
      base(d, '["openai", "anthropic"]', '[models]\nchains.ui = ["grok-4.7"]\n[projects.gone]\nfolder = "./nope"').replace(
        'command = ["bun", "tools/t.ts"]',
        'command = ["bun", "tools/missing.ts"]',
      ),
    );
    writeFileSync(join(dir, "tools", "t.schema.json"), "{not json");
    const r = await cli("check", dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`projects.gone.folder: folder not found (${join(dir, "nope")})`);
    expect(r.err).toContain(`tools.0 (t).command: script not found (${join(dir, "tools", "missing.ts")})`);
    expect(r.err).toContain("tools.0 (t).input: not valid JSON");
    expect(r.err).toContain('chain "ui" is empty for the profile');
    expect(r.err).toContain('chain "ui" is empty for project client-a');
  });

  test("schema errors print with the key path", async () => {
    const dir = workspace(() => 'name = "Bad Name"\nprompt = "AGENTS.md"\nproviders = ["openai"]\n');
    const r = await cli("check", dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain("kmalu.toml: name: use lower-case letters, digits and dashes");
  });
});

describe("kmalu route", () => {
  test("writes the route to the state file and the log", async () => {
    const dir = workspace((d) => base(d, '["openai", "anthropic", "openrouter", "opencode-go"]', '[open_weights]\nroute = "openrouter"'));
    const r = await cli("route", "opencode-go", dir);
    expect(r.code).toBe(0);
    expect(r.out).toBe("kmalu: route openrouter, now opencode-go (set by hand)");
    expect(JSON.parse(readFileSync(join(dir, ".kmalu", "router-state.json"), "utf8"))).toMatchObject({ route: "opencode-go" });
    expect(readFileSync(join(dir, ".kmalu", "log.jsonl"), "utf8")).toContain('"kind":"route_switch"');
    expect((await cli("check", dir)).out).toContain("glm-5.3-flash:medium (opencode-go)");

    expect((await cli("route", "openrouter", dir)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, ".kmalu", "router-state.json"), "utf8")).route).toBeUndefined();
  });

  test("refuses a route the profile does not allow, and bad arguments", async () => {
    const dir = workspace((d) => base(d, '["openai", "anthropic"]'));
    expect((await cli("route", "openrouter", dir)).err).toContain('provider "openrouter" is not in this profile');
    expect((await cli("route", "google")).code).toBe(2);
    expect((await cli("nope")).code).toBe(2);
  });
});

test("both version commands print the build metadata", async () => {
  const flag = await cli("--version");
  expect(flag.code).toBe(0);
  expect(flag.err).toBe("");
  expect(flag.out).toMatch(/^kmalu .+ \(build .+, (?:[0-9a-f]{7,}|unknown)\)$/);
  expect(await cli("version")).toEqual(flag);
});
