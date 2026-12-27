// Starting a daemon process in the background. Used by `kmalu start` and by the daemon's own restart.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "../self";

/** How long a replacement daemon waits for the old one to release the workspace lock. */
export const REPLACEMENT_WAIT_MS = 60_000;

/** The command of a new daemon for `dir`. `wait`: it retries the workspace lock while the old daemon shuts down. */
export function daemonCommand(dir: string, wait = false): string[] {
  return selfCommand("daemon", dir, ...(wait ? ["--wait-for-lock"] : []));
}

/** The control groups of this process on Linux ("" elsewhere or when unreadable). */
export function ownCgroup(platform: string): string {
  if (platform !== "linux") return "";
  try {
    return readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    return "";
  }
}

/**
 * The command that restarts a daemon run by `kmalu service`, or null when this daemon is not run by that service.
 * A replacement started by the old daemon would die with its unit (systemd) or run outside its job (launchd).
 * Only this workspace's own unit or job counts: on Linux the process sits in the cgroup of `kmalu.<name>.service`
 * (this also finds services installed before this check existed; any other `kmalu*.service` unit counts too), on macOS launchd names the job in
 * XPC_SERVICE_NAME. A systemd INVOCATION_ID alone proves nothing: any systemd service or CI job passes it on.
 */
export function serviceRestartCommand(
  name: string,
  o: { env?: Record<string, string | undefined>; platform?: string; uid?: number; cgroup?: string } = {},
): string | null {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const label = `kmalu.${name}`;
  if (platform === "linux") {
    const text = o.cgroup ?? ownCgroup(platform);
    const parts = text.split(/[\n/]/);
    // A kmalu unit saved under another name (kmalu.service) is also a kmalu service: refuse and name it.
    const unit = parts.includes(`${label}.service`) ? `${label}.service` : parts.find((p) => /^kmalu[.\w-]*\.service$/.test(p));
    if (!unit) return null;
    const user = parts.some((p) => /^user@\d+\.service$/.test(p));
    return `systemctl ${user ? "--user " : ""}restart ${unit}`;
  }
  if (platform === "darwin" && env.XPC_SERVICE_NAME === label) return `launchctl kickstart -k gui/${o.uid ?? process.getuid?.() ?? 0}/${label}`;
  return null;
}

export type Launcher = (cmd: string[], dir: string) => void;

/** Spawn `cmd` detached (own process group, output in .kmalu/daemon.log). Throws with a fix when it cannot run. */
export const launchDetached: Launcher = (cmd, dir) => {
  const exe = cmd[0]!;
  if (!existsSync(exe)) throw new Error(`the installed kmalu is missing at ${exe}. Reinstall it, then run: kmalu start ${dir}`);
  const entry = cmd[1]?.endsWith("cli.ts") ? [cmd[1]] : [];
  const probe = Bun.spawnSync([exe, ...entry, "--version"], { stdout: "ignore", stderr: "pipe", timeout: 10_000 });
  if (!probe.success) {
    const why = probe.stderr.toString().trim() || `exit code ${probe.exitCode}`;
    throw new Error(`the installed kmalu at ${exe} does not run (${why}). Reinstall it, then run: kmalu start ${dir}`);
  }
  launchVerified(cmd, dir);
};

/** Automatic updates have already probed this binary asynchronously under the installation lock. */
export function launchVerified(cmd: string[], dir: string) {
  const kd = join(dir, ".kmalu");
  mkdirSync(kd, { recursive: true, mode: 0o700 });
  const fd = openSync(join(kd, "daemon.log"), "a", 0o600);
  try {
    const child = Bun.spawn(cmd, { cwd: dir, stdin: "ignore", stdout: fd, stderr: fd, detached: true, env: process.env });
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}
