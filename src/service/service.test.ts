import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automaticExec, previousExec, servicePins } from "../self";
import { launchAgentPlist, managedCommand, systemdUserUnit } from "./index";

const dir = "/tmp/Sample & Example";
const service = { label: "kmalu.example", dir, command: ["/opt/bin/kmalu", "daemon", dir] };

test("renders a login LaunchAgent with distinct arguments, restart on failure and workspace logs", () => {
  const plist = launchAgentPlist(service);
  expect(plist).toContain("<key>Label</key>\n  <string>kmalu.example</string>");
  expect(plist).toContain(`<array>
    <string>/opt/bin/kmalu</string>
    <string>daemon</string>
    <string>/tmp/Sample &amp; Example</string>
  </array>`);
  expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/tmp/Sample &amp; Example</string>");
  expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
  expect(plist).toContain("<key>SuccessfulExit</key>\n    <false/>");
  expect(plist).toContain("/tmp/Sample &amp; Example/.kmalu/logs/daemon.out.log");
  expect(plist).toContain("/tmp/Sample &amp; Example/.kmalu/logs/daemon.err.log");
  if (process.platform === "darwin") {
    const result = Bun.spawnSync(["/usr/bin/plutil", "-lint", "-"], { stdin: Buffer.from(plist) });
    expect(result.stdout.toString()).toContain("OK");
    expect(result.exitCode).toBe(0);
  }
});

test("renders a systemd user unit and escapes specifiers in paths", () => {
  const path = "/tmp/Example %n $a";
  const unit = systemdUserUnit({ ...service, dir: path, command: ["/opt/bin/kmalu", "daemon", path] });
  expect(unit).toContain("ExecStart=:/bin/sh -c ");
  expect(unit).toContain("'/opt/bin/kmalu' 'daemon' '/tmp/Example %%n $a'");
  expect(unit).toContain("Restart=on-failure");
  expect(unit).toContain("WantedBy=default.target");
});

test("a retained manual upgrade backup never consumes ordinary service retries", () => {
  const ws = mkdtempSync(join(tmpdir(), "service fixture-"));
  const path = join(ws, "example");
  try {
    mkdirSync(join(ws, ".kmalu"));
    writeFileSync(path, "#!/bin/sh\nexit 42\n", { mode: 0o700 });
    writeFileSync(previousExec(path), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    for (let i = 0; i < 3; i++) {
      expect(Bun.spawnSync(managedCommand(path, ws), { cwd: ws }).exitCode).toBe(42);
      expect(existsSync(join(ws, ".kmalu/auto-update-starting"))).toBe(false);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test.each(["pinned", "missing pin", "peer install"])("managed startup bounds failures to one attempt and one recovery (%s)", mode => {
  const pinned = mode === "pinned";
  const ws = mkdtempSync(join(tmpdir(), "service fixture-"));
  const path = join(ws, "example");
  const command = managedCommand(path, ws);
  try {
    expect(launchAgentPlist({ ...service, command })).toContain("<string>--restart-on-failure</string>");
    expect(systemdUserUnit({ ...service, command })).toContain("'--restart-on-failure'");
    mkdirSync(join(ws, ".kmalu"));
    if (!mode.startsWith("peer install")) writeFileSync(join(ws, ".kmalu/auto-update-pending"), "service 2026.01.10");
    const pins = servicePins(path, ws);
    // A peer can replace the shared installation while the manager waits to start this workspace.
    writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const state = mode === "peer install" ? "enabled" : "pending";
    const fail = 'printf "%s\\n" "$@"\nexit 1\n';
    writeFileSync(pins.active, `#!/bin/sh
if [ "$2" = "--update-state" ]; then echo ${state}; exit 0; fi
${fail}`, { mode: 0o700 });
    writeFileSync(pinned ? pins.next : path, "#!/bin/sh\n" + fail, { mode: 0o700 });
    if (mode === "peer install") linkSync(path, automaticExec(path));
    const boot = () => Bun.spawnSync(command, { cwd: ws, stderr: "pipe" });
    expect(boot().stdout.toString().trim().split("\n")).toEqual(["daemon", ws, "--restart-on-failure", ...(pinned ? [path] : [])]);
    expect(boot().stdout.toString().trim().split("\n")).toEqual(["daemon", ws, "--recovery"]);
    const halted = boot();
    expect(halted.exitCode).toBe(0);
    expect(halted.stdout.toString()).toBe("");
    expect(halted.stderr.toString()).toContain("stopping automatic restarts");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
