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
    for (const dir of ["assets", "defaults", "node_modules", "web"]) {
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

  const release = (micro: number, uploaded = true) => JSON.stringify({
    tag_name: `v2026.01.${micro}`, draft: false, prerelease: false,
    assets: uploaded ? [{ name: `kmalu-${target}`, state: "uploaded" }] : [],
  });

  function fixture(candidateBytes = candidate, downloadExit = "0", command = "update", latest = release(10)) {
    const dir = mkdtempSync(join(root, "case-"));
    const installed = join(dir, "kmalu");
    const stage = join(dir, ".kmalu.update");
    const asset = join(dir, "release-asset");
    const log = join(dir, "gh-args");
    copyFileSync(compiled, installed);
    writeFileSync(asset, candidateBytes, { mode: 0o600 });
    writeFileSync(join(dir, "gh"), `#!/bin/sh
printf '%s\\n' "$@" >> "$GH_ARGS"
if [ "$1" = api ]; then [ -n "$RELEASE_JSON" ] || exit 1; printf '%s' "$RELEASE_JSON"; exit 0; fi
while [ "$#" -gt 1 ] && [ "$1" != --output ]; do shift; done
[ "$#" -eq 2 ] || exit 2
/bin/cp "$RELEASE_ASSET" "$2" || exit 3
exit "$DOWNLOAD_EXIT"
`, { mode: 0o700 });
    const inode = statSync(installed).ino;
    const result = Bun.spawnSync([installed, command], {
      cwd: dir,
      env: { PATH: dir, GH_ARGS: log, RELEASE_ASSET: asset, DOWNLOAD_EXIT: downloadExit, RELEASE_JSON: latest },
      stdout: "pipe",
      stderr: "pipe",
    });
    const ghArgs = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
    expect(ghArgs.slice(0, 4)).toEqual(["api", "--hostname", "github.com", "repos/dhawton/kmalu/releases/latest"]);
    if (ghArgs.length > 4) {
      expect(ghArgs.slice(4)).toEqual([
        "release", "download", "v2026.01.10", "--repo", "dhawton/kmalu", "--pattern", `kmalu-${target}`,
        "--output", join(stage, `kmalu-${target}`),
      ]);
    }
    expect(existsSync(stage)).toBe(false);
    return { installed, inode, result };
  }

  test.each(["upgrade", "update"])("%s says from and to which version, installs the validated bytes and says OK", command => {
    const { installed, inode, result } = fixture(candidate, "0", command);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe([
      `kmalu ${command}: running 2026.01.9 (build 7, abc1234). Checking the latest release...`,
      `kmalu ${command}: downloading 2026.01.10 (kmalu-${target})...`,
      `kmalu ${command}: OK. Updated 2026.01.9 -> 2026.01.10. ${installed} now reports: kmalu test version`,
      "Running daemons still use the old version. Restart each one when its agents are idle: kmalu restart <dir>",
      "",
    ].join("\n"));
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

  test("does nothing when already on the latest release, and fails clearly when the check fails", () => {
    const same = fixture(candidate, "0", "update", release(9));
    expect(same.result.exitCode).toBe(0);
    expect(same.result.stdout.toString()).toContain("already up to date (running 2026.01.9, latest release 2026.01.9). Nothing to do.");
    expect(statSync(same.installed).ino).toBe(same.inode);
    const missing = fixture(candidate, "0", "update", release(10, false));
    expect(missing.result.exitCode).toBe(1);
    expect(missing.result.stderr.toString()).toContain(`FAILED: release 2026.01.10 has no kmalu-${target} file`);
    const offline = fixture(candidate, "0", "update", "");
    expect(offline.result.exitCode).toBe(1);
    expect(offline.result.stderr.toString()).toContain("kmalu update: FAILED: gh could not read the latest release");
    expect(offline.result.stderr.toString()).toContain("nothing changed. kmalu 2026.01.9 is still installed.");
    expect(statSync(offline.installed).ino).toBe(offline.inode);
  });

  test("preserves the binary when gh fails after writing a candidate", () => {
    const { installed, inode, result } = fixture(candidate, "1");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).not.toContain("OK.");
    expect(result.stderr.toString()).toContain("FAILED: release download failed");
    expect(result.stderr.toString()).toContain("nothing changed");
    expect(statSync(installed).ino).toBe(inode);
  });

  test("preserves the binary when the candidate fails its version check", () => {
    const { installed, inode, result } = fixture("#!/bin/sh\nexit 1\n");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).not.toContain("OK.");
    expect(result.stderr.toString()).toContain("candidate --version failed");
    expect(statSync(installed).ino).toBe(inode);
  });

  test("restores the binary when placing the candidate fails", () => {
    const { installed, inode, result } = fixture('#!/bin/sh\n/bin/rm "$0"\n');
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).not.toContain("OK.");
    expect(result.stderr.toString()).toContain("Previous binary restored");
    expect(statSync(installed).ino).toBe(inode);
    expect(Bun.spawnSync([installed, "--version"]).success).toBe(true);
  });
});
