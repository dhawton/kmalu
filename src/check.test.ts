import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "./check";

/** A workspace folder whose kmalu.toml has one project given as TOML lines. */
function workspace(project: string[]): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kc-")));
  writeFileSync(join(dir, "AGENTS.md"), "x\n");
  writeFileSync(join(dir, "kmalu.toml"), ['name = "t"', 'prompt = "AGENTS.md"', 'providers = ["openai", "anthropic", "openrouter", "opencode-go"]', "[projects.mono]", ...project].join("\n"));
  return dir;
}

describe("kmalu check: umbrella projects", () => {
  test("a good umbrella passes", async () => {
    const dir = workspace(['folder = "umb"', "umbrella = true", 'worktrees = "wt/{repo}-{id}"']);
    mkdirSync(join(dir, "umb"));
    expect((await check(dir)).problems).toEqual([]);
  });

  test("reports a missing root, a file root and a root that is a Git repo", async () => {
    const dir = workspace(['folder = "umb"', "umbrella = true"]);
    expect((await check(dir)).problems.join("\n")).toContain("folder not found");
    writeFileSync(join(dir, "umb"), "");
    expect((await check(dir)).problems.join("\n")).toContain("not a directory");
    const dir2 = workspace(['folder = "umb"', "umbrella = true"]);
    mkdirSync(join(dir2, "umb", ".git"), { recursive: true });
    expect((await check(dir2)).problems.join("\n")).toContain("is a Git repo");
    // A bare repo has no .git entry.
    const dir3 = workspace(['folder = "umb"', "umbrella = true"]);
    mkdirSync(join(dir3, "umb", "objects"), { recursive: true });
    mkdirSync(join(dir3, "umb", "refs"));
    writeFileSync(join(dir3, "umb", "HEAD"), "ref: refs/heads/main\n");
    expect((await check(dir3)).problems.join("\n")).toContain("is a Git repo");
  });

  test("reports worktree templates without {repo} or {id}", async () => {
    for (const worktrees of ["wt/{id}", "wt/{repo}"]) {
      const dir = workspace(['folder = "umb"', "umbrella = true", `worktrees = "${worktrees}"`]);
      mkdirSync(join(dir, "umb"));
      const r = await check(dir);
      expect(r.ok).toBe(false);
      expect(r.problems.join("\n")).toMatch(/\{repo\}|\{id\}/);
    }
  });

  test("a plain project keeps working, even when its folder is a repo", async () => {
    const dir = workspace(['folder = "umb"', 'worktrees = "wt/{id}"']);
    mkdirSync(join(dir, "umb", ".git"), { recursive: true });
    expect((await check(dir)).problems).toEqual([]);
  });
});
