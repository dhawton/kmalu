import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sandboxCommand } from "./opencode";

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
