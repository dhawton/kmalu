import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_PATH } from "./self";
import { main } from "./cli";

test("update refuses to run from source", async () => {
  const unexpectedOutput = (message: string) => { throw new Error(message); };
  const errors: string[] = [];
  expect(await main(["update"], unexpectedOutput, (message) => errors.push(message))).toBe(1);
  expect(errors).toEqual(["kmalu update: requires a standalone binary and cannot run from source"]);
});

const target = `${process.platform}-${process.arch}`;
describe.skipIf(target !== "darwin-arm64" && target !== "linux-x64")("compiled kmalu update", () => {
  let root: string;
  let compiled: string;
  const candidate = '#!/bin/sh\n[ "$1" = --version ] || exit 2\nprintf "kmalu test version\\n"\n';

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "kmalu-update-test-")));
    compiled = join(root, "compiled");
    const result = Bun.spawnSync([process.execPath, "build", "--compile", CLI_PATH, "--outfile", compiled], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (!result.success) throw new Error(result.stderr.toString());
  }, 30_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function fixture(candidateBytes = candidate, downloadExit = "0") {
    const dir = mkdtempSync(join(root, "case-"));
    const installed = join(dir, "kmalu");
    const stage = join(dir, ".kmalu.update");
    const asset = join(dir, "release-asset");
    const log = join(dir, "gh-args");
    copyFileSync(compiled, installed);
    writeFileSync(asset, candidateBytes, { mode: 0o600 });
    writeFileSync(join(dir, "gh"), `#!/bin/sh
printf '%s\\n' "$@" > "$GH_ARGS"
while [ "$#" -gt 1 ] && [ "$1" != --output ]; do shift; done
[ "$#" -eq 2 ] || exit 2
/bin/cp "$RELEASE_ASSET" "$2" || exit 3
exit "$DOWNLOAD_EXIT"
`, { mode: 0o700 });
    const inode = statSync(installed).ino;
    const result = Bun.spawnSync([installed, "update"], {
      cwd: dir,
      env: { PATH: dir, GH_ARGS: log, RELEASE_ASSET: asset, DOWNLOAD_EXIT: downloadExit },
      stdout: "pipe",
      stderr: "pipe",
    });
    const ghArgs = readFileSync(log, "utf8").trimEnd().split("\n");
    expect(ghArgs).toEqual([
      "release", "download", "--repo", "dhawton/kmalu", "--pattern", `kmalu-${target}`,
      "--output", join(stage, `kmalu-${target}`),
    ]);
    expect(existsSync(stage)).toBe(false);
    return { installed, inode, result };
  }

  test("installs the validated bytes as a fresh executable and only prints the restart command", () => {
    const { installed, inode, result } = fixture();
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("restart the daemon: kmalu stop <dir> && kmalu start <dir>\n");
    expect(statSync(installed).ino).not.toBe(inode);
    expect(statSync(installed).mode & 0o7777).toBe(0o755);
    expect(readFileSync(installed, "utf8")).toBe(candidate);
    expect(Bun.spawnSync([installed, "--version"]).stdout.toString()).toBe("kmalu test version\n");
  });

  test("preserves the binary when gh fails after writing a candidate", () => {
    const { installed, inode, result } = fixture(candidate, "1");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("release download failed");
    expect(statSync(installed).ino).toBe(inode);
  });

  test("preserves the binary when the candidate fails its version check", () => {
    const { installed, inode, result } = fixture("#!/bin/sh\nexit 1\n");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("candidate --version failed");
    expect(statSync(installed).ino).toBe(inode);
  });

  test("restores the binary when placing the candidate fails", () => {
    const { installed, inode, result } = fixture('#!/bin/sh\n/bin/rm "$0"\n');
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("Previous binary restored");
    expect(statSync(installed).ino).toBe(inode);
    expect(Bun.spawnSync([installed, "--version"]).success).toBe(true);
  });
});
