import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli";

test("update and upgrade refuse to run from source or accept unexpected arguments", async () => {
  const unexpectedOutput = (message: string) => { throw new Error(message); };
  for (const command of ["update", "upgrade"]) {
    const errors: string[] = [];
    const err = (message: string) => errors.push(message);
    expect(await main([command], unexpectedOutput, err)).toBe(1);
    expect(errors).toEqual([`kmalu ${command}: requires a standalone binary and cannot run from source`]);
    expect(await main([command, "--check"], unexpectedOutput, err)).toBe(1);
    expect(await main([command, "--check", "--other"], unexpectedOutput, err)).toBe(2);
  }
});

const target = `${process.platform}-${process.arch}`;
describe.skipIf(target !== "darwin-arm64" && target !== "linux-x64")("compiled kmalu update", () => {
  let root: string;
  let compiled: string;
  const candidate = '#!/bin/sh\n[ "$1" = --version ] || exit 2\nprintf "kmalu test version\\n"\n';

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "kmalu-update-test-")));
    compiled = join(root, "compiled");
    // Give the test binary a known running version without changing the checkout.
    cpSync(import.meta.dir, join(root, "src"), { recursive: true });
    for (const dir of ["assets", "defaults", "node_modules"]) {
      symlinkSync(join(import.meta.dir, "..", dir), join(root, dir));
    }
    writeFileSync(join(root, "src/version.generated.ts"), 'export const versionInfo = { version: "2026.01.9", build: "7", commit: "abc1234" };');
    const result = Bun.spawnSync([process.execPath, "build", "--compile", join(root, "src/cli.ts"), "--outfile", compiled], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (!result.success) throw new Error(result.stderr.toString());
  }, 30_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function fixture(candidateBytes = candidate, downloadExit = "0", command = "update") {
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
    const result = Bun.spawnSync([installed, command], {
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

  test.each(["upgrade", "update"])("%s installs the validated bytes and only prints the restart command", command => {
    const { installed, inode, result } = fixture(candidate, "0", command);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("restart the daemon: kmalu restart <dir>\n");
    expect(statSync(installed).ino).not.toBe(inode);
    expect(statSync(installed).mode & 0o7777).toBe(0o755);
    expect(readFileSync(installed, "utf8")).toBe(candidate);
    expect(Bun.spawnSync([installed, "--version"]).stdout.toString()).toBe("kmalu test version\n");
  });

  test("upgrade --check asks for fresh metadata only and handles missing gh, auth and offline failures", () => {
    const dir = mkdtempSync(join(root, "check-"));
    const log = join(dir, "args");
    const inode = statSync(compiled).ino;
    const run = (response = "") => Bun.spawnSync([compiled, "upgrade", "--check"], {
      cwd: dir, env: { PATH: dir, GH_ARGS: log, RESPONSE: response }, stderr: "pipe", stdout: "pipe",
    });
    const missing = run();
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain("GitHub CLI (gh) was not found on PATH");
    writeFileSync(join(dir, "gh"), `#!/bin/sh
printf '%s\\n' "$@" > "$GH_ARGS"
[ "$GH_PROMPT_DISABLED" = 1 ] && [ "$PWD" = / ] || exit 1
[ -n "$RESPONSE" ] || { echo "offline" >&2; exit 1; }
printf '%s' "$RESPONSE"
`, { mode: 0o700 });
    const offline = run();
    expect(offline.exitCode).toBe(1);
    expect(offline.stderr.toString()).toContain("gh auth status");
    for (const [micro, status] of [[10, "Update available"], [9, "No update available"]] as const) {
      const result = run(JSON.stringify({
        tag_name: `v2026.01.${micro}`, draft: false, prerelease: false,
        assets: [{ name: `kmalu-${target}`, state: "uploaded" }],
      }));
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe(`${status} (running 2026.01.9, latest 2026.01.${micro})\n`);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "api", "--hostname", "github.com", "repos/dhawton/kmalu/releases/latest",
      ]);
    }
    expect(statSync(compiled).ino).toBe(inode);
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
