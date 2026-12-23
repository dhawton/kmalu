import { expect, test } from "bun:test";
import { launchAgentPlist, systemdUserUnit } from "./index";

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
