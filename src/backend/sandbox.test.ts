import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sandboxCommand } from "./opencode";

test.skipIf(process.platform !== "darwin")("OpenCode worker in a git worktree can commit only when the git common dir is writable", () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-git-")));
  const repo = join(parent, "repo");
  const wt = join(parent, "wt");
  const temp = join(parent, "temp");
  const env = { HOME: parent, TMPDIR: temp, PATH: process.env.PATH, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
  const run = (cmd: string[], cwd: string) => Bun.spawnSync(cmd, { cwd, env, stderr: "pipe" });
  try {
    mkdirSync(repo);
    mkdirSync(temp);
    for (const c of [["git", "init", "-q", "-b", "main"], ["git", "commit", "-q", "--allow-empty", "-m", "init"], ["git", "worktree", "add", "-q", "-b", "kmalu/t1", wt]]) {
      expect(run(c, repo).exitCode).toBe(0);
    }
    writeFileSync(join(wt, "a.txt"), "x");
    const common = run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], wt).stdout.toString().trim();
    const commit = ["/bin/sh", "-c", "git add a.txt && git commit -q -m work"];
    expect(run(sandboxCommand(wt, temp, env, commit), wt).exitCode).not.toBe(0);
    expect(run(sandboxCommand(wt, temp, env, commit, [common]), wt).exitCode).toBe(0);
    expect(run(["git", "log", "--oneline", "-1", "kmalu/t1"], repo).stdout.toString()).toContain("work");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("OpenCode read-only worker writes temp only: not the folder, not the extra folders", () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-ro-")));
  const cwd = join(parent, "umbrella");
  const repo = join(cwd, "repo");
  const temp = join(parent, "temp");
  try {
    mkdirSync(repo, { recursive: true });
    mkdirSync(temp);
    const write = (path: string) => Bun.spawnSync(
      sandboxCommand(cwd, temp, { HOME: parent }, ["/bin/sh", "-c", `echo x > ${JSON.stringify(path)}`], [repo], true),
      { cwd, env: { HOME: parent, TMPDIR: temp } },
    ).exitCode;
    expect(write(join(cwd, "a"))).not.toBe(0);
    expect(write(join(repo, "a"))).not.toBe(0);
    expect(write(join(temp, "a"))).toBe(0);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("OpenCode read-only folder stays protected when runtime paths lie inside it or above it", () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-ro2-")));
  // The folder sits under <parent>/opencode, which is the runtime data dir when XDG_DATA_HOME is <parent> (an ancestor).
  const cwd = join(parent, "opencode", "umbrella");
  const outside = join(parent, "outside");
  try {
    mkdirSync(join(cwd, "state"), { recursive: true });
    mkdirSync(outside);
    const probe = (readOnly: boolean, env: Record<string, string>, temp: string, path: string) => Bun.spawnSync(
      sandboxCommand(cwd, temp, env, ["/bin/sh", "-c", `echo x > ${JSON.stringify(path)}`], [], readOnly),
      { cwd, env: { ...env, TMPDIR: temp } },
    ).exitCode;
    // Temp and XDG state inside the folder: no write there. Parent as XDG home (an ancestor): no write into the folder.
    for (const env of [{ HOME: parent, XDG_DATA_HOME: join(cwd, "state") }, { HOME: parent, XDG_DATA_HOME: parent }]) {
      expect(probe(true, env, join(cwd, "state"), join(cwd, "state", "a"))).not.toBe(0);
      expect(probe(true, env, outside, join(cwd, "b"))).not.toBe(0);
    }
    // Runtime state outside the folder still works; so does the same layout for a writable task.
    expect(probe(true, { HOME: parent }, outside, join(outside, "c"))).toBe(0);
    expect(probe(false, { HOME: parent, XDG_DATA_HOME: join(cwd, "state") }, outside, join(cwd, "state", "d"))).toBe(0);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("OpenCode worker can write inside worktree and temp only", () => {
  const parent = mkdtempSync(join(tmpdir(), "sandbox-test-"));
  const cwd = join(parent, "work");
  const temp = join(parent, "temp");
  try {
    mkdirSync(cwd);
    mkdirSync(temp);
    const cmd = sandboxCommand(cwd, temp, { HOME: parent }, [process.execPath, "-e", `
      import { writeFileSync } from "node:fs";
      writeFileSync("inside", "ok");
      writeFileSync("../temp/inside", "ok");
      try { writeFileSync("../outside", "bad"); process.exit(1); }
      catch (error) { if (error.code !== "EPERM" && error.code !== "EACCES") throw error; }
    `]);
    const result = Bun.spawnSync(cmd, { cwd, stderr: "inherit", env: { HOME: parent, TMPDIR: temp } });
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
