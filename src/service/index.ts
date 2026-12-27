import { automaticExec, COMPILED, installedExec, servicePins, selfCommand } from "../self";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "../config";
import { automaticVersion, managedHandoff } from "../daemon/auto-update";
import { releaseAsset } from "../upgrade-check";

type Service = {
  label: string;
  dir: string;
  command: string[];
  path?: string;
};

function logs(dir: string) {
  const folder = join(dir, ".kmalu", "logs");
  return { folder, stdout: join(folder, "daemon.out.log"), stderr: join(folder, "daemon.err.log") };
}

function xml(value: string) {
  return value.replace(/[&<>"'\r]/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;", "\r": "&#13;",
  })[ch]!);
}

export function launchAgentPlist(service: Service): string {
  const { stdout, stderr } = logs(service.dir);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(service.label)}</string>
  <key>ProgramArguments</key>
  <array>
${service.command.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(service.dir)}</string>
${service.path ? `  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(service.path)}</string>
  </dict>
` : ""}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(stdout)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(stderr)}</string>
</dict>
</plist>
`;
}

function unitQuote(value: string) {
  return JSON.stringify(value.replaceAll("%", "%%"));
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function systemdUserUnit(service: Service): string {
  const { folder, stdout, stderr } = logs(service.dir);
  const script = `cd ${shellQuote(service.dir)} && /bin/mkdir -p -- ${shellQuote(folder)} && exec ${service.command.map(shellQuote).join(" ")} >>${shellQuote(stdout)} 2>>${shellQuote(stderr)}`;
  return `# ${service.label}.service
[Unit]
Description=kmalu daemon (${service.label})

[Service]
Type=exec
${service.path ? `Environment=${unitQuote(`PATH=${service.path}`)}\n` : ""}ExecStart=:/bin/sh -c ${unitQuote(script)}
Restart=on-failure
RestartSec=10s

[Install]
WantedBy=default.target
`;
}

/**
 * The manager executes this guard even if the new binary fails before entering daemonMain.
 * For a pending update or a peer replacing the active inode, allow one boot and one fallback, then exit successfully
 * so neither KeepAlive nor Restart=on-failure can loop. Both managers start in the workspace.
 * After shifting, $0 is the workspace active pin and $1 the installation. Ask the working pin to check the current
 * opt-in before using either. The -ef inode comparison is supported by macOS sh and Linux dash/bash.
 */
export function managedCommand(path: string, dir: string): string[] {
  const pins = servicePins(path, dir);
  const script = `next=$1
published=$2
shift 2
state=
peer=
if [ "$published" -ef "$1" ] && ! [ "$0" -ef "$1" ]; then peer=yes; fi
if [ -x "$0" ] && { [ -f .kmalu/auto-update-pending ] || [ "$peer" = yes ]; }; then
  state=$("$0" service --update-state "$3" 2>/dev/null) || state=
fi
if [ "$state" = pending ] || { [ "$state" = enabled ] && [ "$peer" = yes ]; }; then
  if ! /bin/mkdir -m 700 .kmalu/auto-update-starting 2>/dev/null; then
    if /bin/mkdir -m 700 .kmalu/auto-update-starting/recovery 2>/dev/null; then
      echo "kmalu update: startup failed, running previous binary in recovery mode" >&2
      exec "$0" daemon "$3" --recovery
    fi
    echo "kmalu update: startup failed and recovery unavailable, stopping automatic restarts" >&2
    exit 0
  fi
  if [ "$state" = pending ] && [ -x "$next" ]; then exec "$next" daemon "$3" --restart-on-failure "$1"; fi
fi
exec "$@"`;
  return ["/bin/sh", "-c", script, pins.active, pins.next, automaticExec(path), path, "daemon", dir, "--restart-on-failure"];
}

function daemonCommand(dir: string, enabled: boolean): string[] {
  return enabled && COMPILED && releaseAsset && automaticVersion() ? managedCommand(installedExec(), dir) : selfCommand("daemon", dir);
}

function launchctl(args: string[]) {
  // launchctl print can include the service's environment. Only its exit status is needed.
  return Bun.spawnSync(["/bin/launchctl", ...args], { stdout: "ignore", stderr: "pipe" });
}

function requireLaunchctl(args: string[]) {
  const result = launchctl(args);
  if (!result.success) throw new Error(`launchctl ${args[0]} failed: ${result.stderr.toString().trim()}`);
}

async function manageLaunchAgent(action: string, service: Service, out: (text: string) => void) {
  const agentsDir = join(homedir(), "Library", "LaunchAgents");
  const plist = join(agentsDir, `${service.label}.plist`);
  const domain = `gui/${process.getuid!()}`;
  const target = `${domain}/${service.label}`;
  const installed = await readFile(plist, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const loaded = launchctl(["print", target]).success;

  if (action === "status") {
    out(`${service.label} is ${installed === null ? "not installed" : "installed"} and ${loaded ? "loaded" : "not loaded"} (${plist})`);
    return;
  }
  if (action === "uninstall") {
    if (loaded) requireLaunchctl(["bootout", target]);
    if (installed !== null) await unlink(plist);
    out(`Uninstalled ${service.label}`);
    return;
  }

  const content = launchAgentPlist(service);
  if (installed !== null && installed !== content)
    throw new Error(`${plist} already exists with different settings. Uninstall it before installing these settings.`);
  await mkdir(logs(service.dir).folder, { recursive: true, mode: 0o700 });
  if (installed === null) {
    await mkdir(agentsDir, { recursive: true });
    await writeFile(plist, content, { flag: "wx", mode: 0o600 });
  }
  if (!loaded) requireLaunchctl(["bootstrap", domain, plist]);
  out(`Installed ${service.label} at ${plist}`);
}

export async function serviceMain(args: string[], out = console.log, err = console.error): Promise<number> {
  const [action, path = "."] = args;
  // Private guard query from the generated service. Never invoke the manager here.
  if (action === "--update-state" && args.length === 2) {
    try {
      if (!COMPILED || !releaseAsset || !automaticVersion() || !(await loadConfig(path)).workspace.daemon.auto_update) return 1;
      out(managedHandoff(path) ? "pending" : "enabled");
      return 0;
    } catch {
      return 1;
    }
  }
  if (!action || !["install", "uninstall", "status"].includes(action) || args.length > 2 || path.startsWith("-")) {
    err("usage: kmalu service install|uninstall|status [dir]");
    return 2;
  }
  try {
    const dir = resolve(path);
    const config = await loadConfig(dir);
    const service = { label: `kmalu.${config.workspace.name}`, dir, command: daemonCommand(dir, config.workspace.daemon.auto_update), path: process.env.PATH };
    if (process.platform === "darwin") await manageLaunchAgent(action, service, out);
    else if (process.platform === "linux") out(systemdUserUnit(service));
    else throw new Error(`unsupported platform ${process.platform}`);
    return 0;
  } catch (error) {
    err(`kmalu service: ${(error as Error).message}`);
    return 1;
  }
}
