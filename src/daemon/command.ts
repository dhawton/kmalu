// `kmalu daemon`, `kmalu start`, `kmalu stop`.
import { mkdirSync, openSync, closeSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConfigError, loadConfig } from "../config";
import { Daemon, DaemonLockedError } from "./daemon";
import { selfCommand } from "../self";
import { RealHerd } from "./herdr";
import { PROTOCOL_VERSION, SOCKET_NAME } from "./protocol";
import { connect, type Client } from "./server";

type Print = (s: string) => void;

export const socketFor = (dir: string) => join(resolve(dir), ".kmalu", SOCKET_NAME);

/** A CLI connection to a running daemon, or null when none answers. */
export async function cliClient(dir: string): Promise<Client | null> {
  let c: Client;
  try {
    c = await connect(socketFor(dir));
  } catch {
    return null;
  }
  c.send({ type: "hello", v: PROTOCOL_VERSION, client: "cli" });
  try {
    const m = await c.wait((x) => x.type === "welcome" || x.type === "error", 5000);
    if (m.type === "welcome") return c;
  } catch {
    // no answer
  }
  c.close();
  return null;
}

/** `kmalu daemon [dir]`: run the daemon in the foreground until `kmalu stop`, SIGTERM or SIGINT. */
export async function daemonMain(args: string[], out: Print, err: Print): Promise<number> {
  const dir = resolve(args[0] ?? ".");
  let daemon: Daemon;
  try {
    daemon = new Daemon({ config: await loadConfig(dir), herd: RealHerd.fromEnv() });
    await daemon.start();
  } catch (e) {
    if (e instanceof ConfigError || e instanceof DaemonLockedError) {
      err(`kmalu daemon: ${e.message}`);
      return 1;
    }
    throw e;
  }
  const stop = () => void daemon.stop();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("SIGHUP", () => {}); // a closed terminal does not stop the agents
  out(`kmalu daemon: running for ${dir} (pid ${process.pid}, socket ${daemon.socketPath})`);
  await daemon.stopped;
  out("kmalu daemon: stopped");
  return 0;
}

/** Start the daemon in the background (its own process group, output in .kmalu/daemon.log). True when it answers. */
export async function spawnDaemon(dir: string, timeoutMs = 15_000): Promise<boolean> {
  const kd = join(dir, ".kmalu");
  mkdirSync(kd, { recursive: true, mode: 0o700 });
  const fd = openSync(join(kd, "daemon.log"), "a", 0o600);
  try {
    const p = Bun.spawn(selfCommand("daemon", dir), { cwd: dir, stdin: "ignore", stdout: fd, stderr: fd, detached: true, env: process.env });
    p.unref();
  } finally {
    closeSync(fd);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const c = await cliClient(dir);
    if (c) {
      c.close();
      return true;
    }
    await Bun.sleep(150);
  }
  return false;
}

/** `kmalu start [dir]`: logo, the daemon in the background (if it does not run yet), then `kmalu view orchestrator` here. */
export async function startMain(args: string[], out: Print, err: Print): Promise<number> {
  const dir = resolve(args[0] ?? ".");
  const { logoText, stdoutLogoEnv } = await import("../view/logo");
  const logo = logoText(stdoutLogoEnv());
  if (logo) process.stdout.write(logo);
  try {
    await loadConfig(dir);
  } catch (e) {
    if (e instanceof ConfigError) {
      err(e.message);
      return 1;
    }
    throw e;
  }
  const running = await cliClient(dir);
  if (running) running.close();
  else if (!(await spawnDaemon(dir))) {
    err(`kmalu start: the daemon did not come up. See ${join(dir, ".kmalu", "daemon.log")}`);
    return 1;
  } else out(`kmalu: daemon started for ${dir}`);
  const { viewMain } = await import("../view/command");
  return viewMain(["orchestrator", "--dir", dir], err, { banner: null });
}

/** `kmalu stop [dir]`: stop the daemon and all its agents. */
export async function stopMain(args: string[], out: Print, err: Print): Promise<number> {
  const dir = resolve(args[0] ?? ".");
  const c = await cliClient(dir);
  if (!c) {
    err(`kmalu stop: no daemon runs for ${dir}`);
    return 1;
  }
  c.send({ type: "shutdown" });
  await Promise.race([c.closed, Bun.sleep(20_000)]);
  out(`kmalu: daemon for ${dir} stopped`);
  return 0;
}
