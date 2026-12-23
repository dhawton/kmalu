// Starting a daemon process in the background. Used by `kmalu start` and by the daemon's own restart.
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "../self";

/** How long a replacement daemon waits for the old one to release the workspace lock. */
export const REPLACEMENT_WAIT_MS = 60_000;

/** The command of a new daemon for `dir`. `wait`: it retries the workspace lock while the old daemon shuts down. */
export function daemonCommand(dir: string, wait = false): string[] {
  return selfCommand("daemon", dir, ...(wait ? ["--wait-for-lock"] : []));
}

/**
 * The command that restarts a daemon run by `kmalu service`, or null when this daemon is not run by a service manager.
 * A replacement started by the old daemon would die with its unit (systemd) or run outside its job (launchd).
 */
export function serviceRestartCommand(name: string, env: Record<string, string | undefined> = process.env, platform: string = process.platform, uid = process.getuid?.() ?? 0): string | null {
  const label = `kmalu.${name}`;
  if (platform === "linux" && env.INVOCATION_ID) return `systemctl --user restart ${label}`;
  if (platform === "darwin" && env.XPC_SERVICE_NAME === label) return `launchctl kickstart -k gui/${uid}/${label}`;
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
  const kd = join(dir, ".kmalu");
  mkdirSync(kd, { recursive: true, mode: 0o700 });
  const fd = openSync(join(kd, "daemon.log"), "a", 0o600);
  try {
    Bun.spawn(cmd, { cwd: dir, stdin: "ignore", stdout: fd, stderr: fd, detached: true, env: process.env }).unref();
  } finally {
    closeSync(fd);
  }
};
