import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdLock } from "./bus/lock";
import { automaticExec, previousExec, servicePins } from "./self";
import { managedCommand } from "./service";
import { cliSession, spawnDaemon } from "./daemon/command";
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
  let candidate: string;
  const script = '#!/bin/sh\n[ "$1" = --version ] || exit 2\nprintf "kmalu 2026.01.10 (build 8, abc1234)\\n"\n';

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "kmalu-update-test-")));
    compiled = join(root, "compiled");
    // Give the test binary a known running version without changing the checkout.
    cpSync(import.meta.dir, join(root, "src"), { recursive: true });
    for (const dir of ["assets", "defaults", "node_modules", "web"]) {
      symlinkSync(join(import.meta.dir, "..", dir), join(root, dir));
    }
    // A CI runner can itself be in a systemd unit. Isolate service detection in the copied fixture.
    const launch = join(root, "src/daemon/launch.ts");
    writeFileSync(launch, readFileSync(launch, "utf8").replace('readFileSync("/proc/self/cgroup", "utf8")', 'process.env.TEST_CGROUP ?? ""'));
    // Publish a peer's binary after exec but before the daemon can snapshot its own version.
    const updater = join(root, "src/daemon/auto-update.ts");
    writeFileSync(updater, readFileSync(updater, "utf8").replace("async function prepare() {", `async function prepare() {
      if (process.env.CASE === "offline" && existsSync(path + ".peer")) {
        renameSync(path, previousExec(path));
        renameSync(path + ".peer", path);
      }`));
    writeFileSync(join(root, "src/version.generated.ts"), 'export const versionInfo = { version: "2026.01.9", build: process.env.CASE === "dev" ? "local" : "7", commit: "abc1234" };');
    const result = Bun.spawnSync([process.execPath, "build", "--compile", join(root, "src/cli.ts"), "--outfile", compiled], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (!result.success) throw new Error(result.stderr.toString());
    candidate = join(root, "candidate");
    writeFileSync(join(root, "src/version.generated.ts"), 'export const versionInfo = { version: "2026.01.10", build: "8", commit: "abc1234" };');
    const cli = join(root, "src/cli.ts");
    writeFileSync(cli, readFileSync(cli, "utf8").replace("if (import.meta.main)", 'if (process.argv[2] === "daemon" && process.env.FAIL_BOOT) process.exit(1); if (import.meta.main)'));
    const build = Bun.spawnSync([process.execPath, "build", "--compile", cli, "--outfile", candidate]);
    expect(build.exitCode).toBe(0);
  }, 30_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const release = (micro: number, uploaded = true) => JSON.stringify({
    tag_name: `v2026.01.${micro}`, draft: false, prerelease: false,
    assets: uploaded ? [{ name: `kmalu-${target}`, state: "uploaded" }] : [],
  });

  function fixture(source = candidate, downloadExit = "0", command = "update", latest = release(10), blockBackup = false) {
    const dir = mkdtempSync(join(root, "case-"));
    const installed = join(dir, "kmalu");
    const asset = join(dir, "release-asset");
    const log = join(dir, "gh-args");
    copyFileSync(compiled, installed);
    if (blockBackup) mkdirSync(join(dir, ".kmalu.previous"));
    if (source === script) writeFileSync(asset, source, { mode: 0o600 });
    else copyFileSync(source, asset);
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
        "--output", expect.stringMatching(/\/\.kmalu\.update-[^/]+\/kmalu-[^/]+$/),
      ]);
    }
    expect(readdirSync(dir).filter(name => name.startsWith(".kmalu.update-"))).toEqual([]);
    return { installed, inode, result };
  }

  test.each(["upgrade", "update"])("%s says from and to which version, installs the validated bytes and says OK", command => {
    const { installed, inode, result } = fixture(candidate, "0", command);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe([
      `kmalu ${command}: running 2026.01.9 (build 7, abc1234). Checking the latest release...`,
      `kmalu ${command}: downloading 2026.01.10 (kmalu-${target})...`,
      `kmalu ${command}: OK. Updated 2026.01.9 -> 2026.01.10. ${installed} now reports: kmalu 2026.01.10 (build 8, abc1234)`,
      "Running daemons still use the old version. Restart each one when its agents are idle: kmalu restart <dir>",
      "",
    ].join("\n"));
    expect(statSync(installed).ino).not.toBe(inode);
    expect(statSync(installed).mode & 0o7777).toBe(0o755);
    expect(statSync(join(installed, "..", ".kmalu.previous")).ino).toBe(inode);
    expect(existsSync(automaticExec(installed))).toBe(false);
    expect(Bun.SHA256.hash(readFileSync(installed), "hex")).toBe(Bun.SHA256.hash(readFileSync(candidate), "hex"));
    expect(Bun.spawnSync([installed, "--version"]).stdout.toString()).toBe("kmalu 2026.01.10 (build 8, abc1234)\n");
  }, 20_000);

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
  }, 30_000);

  test("preserves the binary when gh fails after writing a candidate", () => {
    const { installed, inode, result } = fixture(candidate, "1");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).not.toContain("OK.");
    expect(result.stderr.toString()).toContain("FAILED: release download failed");
    expect(result.stderr.toString()).toContain("nothing changed");
    expect(statSync(installed).ino).toBe(inode);
  });

  test("rejects a non-native executable even without a digest", () => {
    const { installed, inode, result } = fixture(script);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).not.toContain("OK.");
    expect(result.stderr.toString()).toContain("platform mismatch");
    expect(statSync(installed).ino).toBe(inode);
  });

  test("keeps the binary in place when atomic publication fails", () => {
    const { installed, inode, result } = fixture(candidate, "0", "update", release(10), true);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).not.toContain("OK.");
    expect(result.stderr.toString()).toContain("nothing changed");
    expect(statSync(installed).ino).toBe(inode);
    expect(Bun.spawnSync([installed, "--version"]).success).toBe(true);
  }, 20_000);

  test("rejects a wrong version, digest, size or platform before publication", () => {
    const wrong = fixture(compiled);
    expect(wrong.result.stderr.toString()).toContain("version does not match");
    expect(statSync(wrong.installed).ino).toBe(wrong.inode);
    for (const [metadata, message] of [
      [{ digest: "sha256:" + "a".repeat(64) }, "SHA-256 mismatch"],
      [{ digest: "sha256:" + Bun.SHA256.hash(script, "hex") }, "platform mismatch"],
      [{ size: 2 }, "size mismatch"],
    ] as const) {
      const data = JSON.parse(release(10));
      Object.assign(data.assets[0], metadata);
      const { result, installed, inode } = fixture(script, "0", "update", JSON.stringify(data));
      expect(result.stderr.toString()).toContain(message);
      expect(statSync(installed).ino).toBe(inode);
    }
  }, 30_000);

  test("only opted-in automatic service handoffs consume a retry and recover on the previous version", async () => {
    const ws = realpathSync(mkdtempSync("/tmp/km-retry-"));
    try {
      await serviceRetries(ws);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  }, 35_000);

  async function serviceRetries(ws: string) {
    const bin = join(ws, "kmalu");
    const pins = servicePins(bin, ws);
    mkdirSync(join(ws, ".kmalu"));
    writeFileSync(join(ws, "AGENTS.md"), "Example");
    const config = (enabled: boolean) => writeFileSync(join(ws, "kmalu.toml"), `name = "test"
prompt = "AGENTS.md"
providers = ["openai", "anthropic"]
[web]
listen = "off"
[daemon]
auto_update = ${enabled}
`);
    copyFileSync(candidate, bin);
    copyFileSync(compiled, previousExec(bin));
    const boot = () => Bun.spawnSync(managedCommand(bin, ws), { cwd: ws, timeout: 5000, env: { HOME: ws, PATH: ws, FAIL_BOOT: "1" } });
    config(false);
    for (const stale of [false, true]) {
      if (stale) {
        copyFileSync(compiled, pins.active);
        copyFileSync(candidate, pins.next);
        writeFileSync(join(ws, ".kmalu/auto-update-pending"), "service 2026.01.10");
      }
      for (let i = 0; i < 3; i++) {
        expect(boot().exitCode).toBe(1);
        expect(existsSync(join(ws, ".kmalu/auto-update-starting"))).toBe(false);
      }
    }
    // The disabled workspace still has the old generated wrapper. A transient
    // lock with no listener must not make the manager think startup succeeded.
    const lock = holdLock(join(ws, ".kmalu/daemon.lock"))!;
    try {
      const locked = Bun.spawnSync(managedCommand(bin, ws), {
        cwd: ws, timeout: 5000, env: { HOME: ws, PATH: ws },
      });
      expect(locked.exitCode).toBe(1);
      expect(locked.stderr.toString()).toContain("another kmalu daemon runs");
      expect(existsSync(join(ws, ".kmalu/auto-update-starting"))).toBe(false);
    } finally {
      lock.release();
    }
    let launched = false;
    await spawnDaemon(ws, 0, () => { launched = true; });
    expect(launched).toBe(true);
    config(true);
    const marker = join(ws, ".kmalu/auto-update-pending");
    rmSync(marker);
    // Even when enabled, a manual replacement differs from the active pin but
    // has no handoff. A stale publication link must not consume any attempts.
    linkSync(pins.active, automaticExec(bin));
    for (let i = 0; i < 2; i++) {
      expect(boot().exitCode).toBe(1);
      expect(existsSync(join(ws, ".kmalu/auto-update-starting"))).toBe(false);
    }
    writeFileSync(marker, "service 2026.01.10");
    expect(boot().exitCode).toBe(1);
    expect(existsSync(join(ws, ".kmalu/auto-update-starting"))).toBe(true);
    const recovery = Bun.spawn(managedCommand(bin, ws), {
      cwd: ws, env: { HOME: ws, PATH: ws, FAIL_BOOT: "1" }, stdout: "ignore", stderr: Bun.file(join(ws, "stderr")),
    });
    try {
      for (let i = 0; i < 200; i++) {
        const session = await cliSession(ws);
        if (session) {
          expect(session.pid).toBe(recovery.pid);
          session.client.send({ type: "shutdown" });
          break;
        }
        await Bun.sleep(50);
      }
      expect(await Promise.race([recovery.exited, Bun.sleep(5000)])).toBe(0);
      expect(readFileSync(join(ws, "stderr"), "utf8")).toContain("recovery mode, automatic updates paused");
    } finally {
      if (recovery.exitCode === null) recovery.kill();
    }
  }

  test("managed restart, unknown supervisor, bad digest and opt-out during download", async () => {
    const dir = realpathSync(mkdtempSync("/tmp/km-svc-"));
    const data = JSON.parse(release(10));
    data.assets[0].digest = "sha256:" + Bun.SHA256.hash(readFileSync(candidate), "hex");
    try {
      writeFileSync(join(dir, "gh"), `#!/bin/sh
if [ "$CASE" = offline ]; then exit 1; fi
if [ "$1" = api ]; then printf '%s' "$RELEASE_JSON"; exit 0; fi
if [ "$CASE" = disable ]; then /usr/bin/sed 's/auto_update = true/auto_update = false/' "$HOME/kmalu.toml" > "$HOME/disabled" && /bin/mv "$HOME/disabled" "$HOME/kmalu.toml"; fi
while [ "$#" -gt 1 ] && [ "$1" != --output ]; do shift; done
/bin/cp "$CANDIDATE" "$2"
`, { mode: 0o700 });
      for (const [mode, expected] of [
        ["dev", "running for"], ["managed", "awaiting confirmation"], ["suppressed", "Automatic restart for this version is suppressed"],
        ["unknown", "cannot verify service restart policy"], ["offline", "gh could not read"],
        ["digest", "SHA-256 mismatch"], ["disable", "automatic updates disabled"],
      ] as const) {
        const ws = join(dir, mode);
        mkdirSync(join(ws, ".kmalu"), { recursive: true });
        const bin = join(ws, "kmalu");
        copyFileSync(compiled, bin);
        const inode = statSync(bin).ino;
        writeFileSync(join(ws, "AGENTS.md"), "Example");
        writeFileSync(join(ws, "kmalu.toml"), `name = "test"
prompt = "AGENTS.md"
providers = ["openai", "anthropic"]
[web]
listen = "off"
[daemon]
auto_update = true
`);
        const pins = servicePins(bin, ws);
        if (mode === "dev") writeFileSync(join(ws, ".kmalu/auto-update-pending"), "2026.01.10");
        if (mode === "offline") copyFileSync(candidate, bin + ".peer");
        if (mode === "managed") writeFileSync(join(ws, ".kmalu/auto-update-pending"), "invalid");
        if (mode === "suppressed") {
          writeFileSync(join(ws, ".kmalu/auto-update-pending"), "service 2026.01.10");
          copyFileSync(compiled, pins.next);
          copyFileSync(compiled, pins.active);
        }
        const activeBefore = mode === "suppressed" ? statSync(pins.active).ino : undefined;
        const env = {
          PATH: dir, HOME: ws, CANDIDATE: candidate, CASE: mode,
          TEST_CGROUP: "0::/user.slice/user@1000.service/app.slice/kmalu.test.service",
          XPC_SERVICE_NAME: "kmalu.test", RELEASE_JSON: JSON.stringify(mode === "digest"
            ? { ...data, assets: [{ ...data.assets[0], digest: "sha256:" + "0".repeat(64) }] } : data),
        };
        const cmd = mode === "unknown" ? [bin, "daemon", ws] : managedCommand(bin, ws);
        const log = join(ws, mode === "dev" ? "stdout" : "stderr");
        const boot = () => Bun.spawn(cmd, { cwd: ws, env, stdout: Bun.file(join(ws, "stdout")), stderr: Bun.file(join(ws, "stderr")) });
        let proc = boot();
        const wait = async (message: string) => {
          for (let i = 0; i < 300; i++) {
            if (existsSync(log) && readFileSync(log, "utf8").includes(message)) return;
            await Bun.sleep(50);
          }
          throw new Error(`expected ${message}, saw ${readFileSync(log, "utf8")}`);
        };
        try {
          await wait(expected);
          if (mode === "managed") {
            expect(await proc.exited).toBe(75);
            let detached = false;
            expect(await spawnDaemon(ws, 1, () => { detached = true; })).toBe(false);
            expect(detached).toBe(false);
            const pinned = statSync(pins.next).ino;
            expect(statSync(pins.active).ino).toBe(inode);
            // Simulate a peer replacing the shared file before the manager gets to run.
            rmSync(bin);
            copyFileSync(compiled, bin);
            proc = boot();
            await wait("confirmed 2026.01.10");
            expect(statSync(pins.active).ino).toBe(pinned);
            expect(existsSync(pins.next)).toBe(false);
            expect(statSync(bin).ino).not.toBe(pinned);
            expect(existsSync(join(ws, ".kmalu/auto-update-starting"))).toBe(false);
          } else if (mode === "suppressed") {
            expect(statSync(pins.active).ino).toBe(activeBefore!);
            expect(existsSync(join(ws, ".kmalu/auto-update-pending"))).toBe(true);
            expect(existsSync(pins.next)).toBe(false);
            expect(existsSync(join(ws, ".kmalu/auto-update-starting"))).toBe(true);
            proc.kill();
            await proc.exited;
            proc = boot();
            await wait("recovery mode, automatic updates paused");
          }
          if (mode === "offline") {
            expect(statSync(pins.active).ino).toBe(inode);
            expect(statSync(previousExec(bin)).ino).toBe(inode);
            expect(statSync(bin).ino).not.toBe(inode);
          } else if (mode !== "managed") expect(statSync(bin).ino === inode).toBe(mode !== "unknown");
          const session = await cliSession(ws);
          expect(session?.pid).toBe(proc.pid);
          session!.client.send({ type: "shutdown" });
          expect(await proc.exited).toBe(0);
          if (mode === "dev") expect(readFileSync(join(ws, ".kmalu/auto-update-pending"), "utf8")).toBe("2026.01.10");
        } finally {
          if (proc.exitCode === null) proc.kill();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  test("two standalone daemons sharing one executable download once and independently confirm their replacements", async () => {
    const dir = realpathSync(mkdtempSync("/tmp/km-up-"));
    const bin = join(dir, "kmalu");
    const next = join(dir, "next");
    const workspaces = ["one", "two", "fail", "off", "suppressed"].map(name => join(dir, name));
    const procs: Bun.Subprocess[] = [];
    const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
    try {
      copyFileSync(compiled, bin);
      copyFileSync(candidate, next);
      const data = JSON.parse(release(10));
      const digest = "sha256:" + Bun.SHA256.hash(readFileSync(next), "hex");
      Object.assign(data.assets[0], { digest, size: statSync(next).size });
      writeFileSync(join(dir, "gh"), `#!/bin/sh
[ "$PWD" = / ] && [ "$GH_PROMPT_DISABLED" = 1 ] || exit 1
echo "$1" >> "$HOME/requests"
if [ "$1" = api ]; then
  while [ ! -e "$HOME/go" ]; do /bin/sleep 0.1; done
  printf '%s' "$RELEASE_JSON"
  exit 0
fi
[ "$3" = v2026.01.10 ] || exit 1
while [ "$#" -gt 1 ] && [ "$1" != --output ]; do shift; done
/bin/cp "$HOME/next" "$2"
`, { mode: 0o700 });
      const requests = () => read(join(dir, "requests")).trim().split("\n");
      for (const ws of workspaces) {
        mkdirSync(ws);
        if (ws.endsWith("suppressed")) {
          mkdirSync(join(ws, ".kmalu"));
          writeFileSync(join(ws, ".kmalu/auto-update-pending"), "2026.01.10");
        }
        writeFileSync(join(ws, "AGENTS.md"), "Example");
        writeFileSync(join(ws, "kmalu.toml"), `name = "test"
prompt = "AGENTS.md"
providers = ["openai", "anthropic"]
[web]
listen = "off"
[daemon]
auto_update = ${!ws.endsWith("off")}
`);
        procs.push(Bun.spawn([bin, "daemon", ws], {
          cwd: ws, env: { HOME: dir, PATH: dir, RELEASE_JSON: JSON.stringify(data), FAIL_BOOT: ws.endsWith("fail") ? "1" : "" }, stdout: "ignore", stderr: Bun.file(join(ws, "stderr")),
        }));
      }
      const updated = () => read(join(dir, "fail/stderr")).includes("recovery mode") &&
        read(join(dir, "suppressed/stderr")).includes("suppressed") && workspaces.slice(0, 2).every(ws => read(join(ws, ".kmalu/daemon.log")).includes("confirmed 2026.01.10"));
      for (let i = 0; i < 160 && requests().length < 4; i++) await Bun.sleep(50);
      expect(requests()).toEqual(["api", "api", "api", "api"]);
      writeFileSync(join(dir, "go"), "");
      for (let i = 0; i < 600 && !updated(); i++) await Bun.sleep(50);
      if (!updated()) throw new Error(workspaces.map(ws => read(join(ws, "stderr")) + read(join(ws, ".kmalu/daemon.log"))).join("\n"));
      expect(requests().filter(r => r === "release")).toHaveLength(1);
      expect(Bun.SHA256.hash(readFileSync(bin), "hex")).toBe(digest.slice(7));
      expect(statSync(automaticExec(bin)).ino).toBe(statSync(bin).ino);
      for (const [i, ws] of workspaces.entries()) {
        const session = await cliSession(ws);
        session?.client.close();
        expect(session).not.toBeNull();
        expect(session?.pid === procs[i]!.pid).toBe(i >= 2);
        expect(existsSync(join(ws, ".kmalu/auto-update-pending"))).toBe(ws.endsWith("fail") || ws.endsWith("suppressed"));
      }
    } finally {
      writeFileSync(join(dir, "go"), "");
      for (const ws of workspaces) {
        const session = await cliSession(ws);
        if (session) {
          session.client.send({ type: "shutdown" });
          await session.client.closed;
        }
      }
      for (const p of procs) if (p.exitCode === null) p.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
