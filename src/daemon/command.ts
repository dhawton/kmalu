// `kmalu daemon`, `kmalu start`, `kmalu stop`, `kmalu restart`.
import { join, resolve } from "node:path";
import { ConfigError, loadConfig } from "../config";
import { managedHandoff, needsRecovery, watchDaemonUpdates } from "./auto-update";
import { Daemon, DaemonLockedError } from "./daemon";
import { daemonCommand, launchDetached, REPLACEMENT_WAIT_MS, type Launcher } from "./launch";
import { RealHerd } from "./herdr";
import { PROTOCOL_VERSION, SOCKET_NAME } from "./protocol";
import { connect, type Client } from "./server";

type Print = (s: string) => void;

export const socketFor = (dir: string) => join(resolve(dir), ".kmalu", SOCKET_NAME);

/** A CLI connection to a running daemon and its process id, or null when none answers. */
export async function cliSession(dir: string): Promise<{ client: Client; pid: number } | null> {
  let c: Client;
  try {
    c = await connect(socketFor(dir));
  } catch {
    return null;
  }
  c.send({ type: "hello", v: PROTOCOL_VERSION, client: "cli" });
  try {
    const m = await c.wait((x) => x.type === "welcome" || x.type === "error", 5000);
    if (m.type === "welcome") return { client: c, pid: m.pid };
  } catch {
    // no answer
  }
  c.close();
  return null;
}

/** A CLI connection to a running daemon, or null when none answers. */
export async function cliClient(dir: string): Promise<Client | null> {
  return (await cliSession(dir))?.client ?? null;
}

/**
 * Start `daemon`. While another daemon holds the workspace lock, retry for up to `waitMs` (a restart's replacement
 * waits for the old daemon to stop). Throws the lock error, with what to do, when the lock stays taken.
 */
export async function startWhenFree(daemon: { start(): Promise<void> }, dir: string, waitMs: number, retryMs = 100): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return await daemon.start();
    } catch (e) {
      if (!(e instanceof DaemonLockedError) || Date.now() >= deadline) {
        if (e instanceof DaemonLockedError && waitMs > 0) {
          throw new DaemonLockedError(`the previous daemon still holds the workspace lock for ${dir}. Stop it with: kmalu stop ${dir}, then run: kmalu start ${dir}`);
        }
        throw e;
      }
      await Bun.sleep(retryMs);
    }
  }
}

/**
 * `kmalu daemon [dir] [--wait-for-lock]`: run the daemon in the foreground until `kmalu stop`, SIGTERM or SIGINT.
 * With `--wait-for-lock` (a restart's replacement) it retries while the old daemon holds the workspace lock.
 */
export async function daemonMain(args: string[], out: Print, err: Print, o: { waitMs?: number; retryMs?: number } = {}): Promise<number> {
  const wait = args.includes("--wait-for-lock");
  const managed = args.includes("--restart-on-failure");
  const recovery = args.includes("--recovery");
  const dir = resolve(args.find((a) => !a.startsWith("--")) ?? ".");
  let daemon: Daemon;
  let handoff = false;
  try {
    const config = await loadConfig(dir);
    daemon = new Daemon({ config, herd: await RealHerd.fromEnv({ dir, name: config.workspace.name }) });
    handoff = config.workspace.daemon.auto_update && managedHandoff(dir);
    if (!managed && !recovery && handoff) {
      err("kmalu daemon: a managed update is pending, check the service log");
      return 1;
    }
    await startWhenFree(daemon, dir, wait ? (o.waitMs ?? REPLACEMENT_WAIT_MS) : 0, o.retryMs ?? 100);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof DaemonLockedError) {
      err(`kmalu daemon: ${e.message}`);
      // A held lock alone does not mean the handoff succeeded. Ordinary service
      // starts must still report failure so the manager retries.
      if (managed && handoff && e instanceof DaemonLockedError) {
        const client = await cliClient(dir);
        if (client) {
          client.close();
          return 0;
        }
      }
      return 1;
    }
    throw e;
  }
  const stop = () => void daemon.stop();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("SIGHUP", () => {}); // a closed terminal does not stop the agents
  out(`kmalu daemon: running for ${dir} (pid ${process.pid}, socket ${daemon.socketPath})`);
  const log = (line: string) => err(`kmalu update: ${line}`);
  if (recovery) log("recovery mode, automatic updates paused. For managed services clear the pending marker and startup guard before restarting, see docs/daemon.md");
  else watchDaemonUpdates(daemon, managed, async () => {
    const session = await cliSession(dir);
    session?.client.close();
    return session?.pid === process.pid;
  }, log);
  await daemon.stopped;
  out("kmalu daemon: stopped");
  if (daemon.replacement && await needsRecovery(daemon.replacement, daemon.dir, async () => {
    const client = await cliClient(dir);
    client?.close();
    return !!client;
  }, log)) {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    return daemonMain([dir, "--recovery"], out, err);
  }
  return daemon.exitCode;
}

/** Start the daemon in the background (its own process group, output in .kmalu/daemon.log). True when it answers. */
export async function spawnDaemon(dir: string, timeoutMs = 15_000, launch: Launcher = launchDetached): Promise<boolean> {
  if (!managedHandoff(dir) || !(await loadConfig(dir)).workspace.daemon.auto_update) launch(daemonCommand(dir), dir);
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
    if (managedHandoff(dir)) err("kmalu start: still waiting for a managed update. Check the service log");
    else err(`kmalu start: the daemon did not come up. See ${join(dir, ".kmalu", "daemon.log")}`);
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

/**
 * `kmalu restart [dir]`: the running daemon saves its state, stops its agents and starts a replacement from the
 * installed binary. This waits until the replacement answers (a different process than the old daemon).
 */
export async function restartMain(args: string[], out: Print, err: Print, o: { timeoutMs?: number; pollMs?: number } = {}): Promise<number> {
  const dir = resolve(args[0] ?? ".");
  const log = join(dir, ".kmalu", "daemon.log");
  const old = await cliSession(dir);
  if (!old) {
    err(`kmalu restart: no daemon runs for ${dir}. Start one with: kmalu start ${dir}`);
    return 1;
  }
  const timeoutMs = o.timeoutMs ?? REPLACEMENT_WAIT_MS + 15_000;
  old.client.send({ type: "restart" });
  try {
    const m = await old.client.wait((x) => x.type === "ok" || x.type === "error", 20_000);
    if (m.type === "error") {
      err(`kmalu restart: ${m.message}`);
      return 1;
    }
  } catch (e) {
    err(`kmalu restart: ${(e as Error).message}`);
    return 1;
  }
  const deadline = Date.now() + timeoutMs;
  // The timer must not outlive a successful close: a pending 75 s timeout would keep the process alive.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([old.client.closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
  while (Date.now() < deadline) {
    const next = await cliSession(dir);
    if (next && next.pid !== old.pid) {
      next.client.close();
      out(`kmalu: daemon for ${dir} restarted (pid ${next.pid})`);
      return 0;
    }
    next?.client.close();
    await Bun.sleep(o.pollMs ?? 150);
  }
  err(`kmalu restart: the new daemon did not come up in time. See ${log}. Start it with: kmalu start ${dir}`);
  return 1;
}

const PLAN_USAGE = 'usage: kmalu plan start "<topic>" [--file <plan.md>] [dir] | kmalu plan done [--force] [dir]';

/** `kmalu plan start|done`: planning mode of the orchestrator, like the page's Plan and Start the work buttons. */
export async function planMain(args: string[], out: Print, err: Print): Promise<number> {
  const [sub, ...rest] = args;
  const flag = (name: string) => rest.indexOf(name);
  const fileAt = flag("--file");
  const file = fileAt >= 0 ? rest[fileAt + 1] : undefined;
  const force = flag("--force") >= 0;
  const words = rest.filter((a, i) => !a.startsWith("--") && (fileAt < 0 || i !== fileAt + 1));
  const topic = sub === "start" ? words.shift() : undefined;
  const ok = sub === "start" ? !!topic?.trim() && !force && (fileAt < 0 || !!file) : sub === "done" && fileAt < 0;
  if (!ok || words.length > 1 || rest.some((a) => a.startsWith("--") && a !== "--file" && a !== "--force")) {
    err(PLAN_USAGE);
    return 2;
  }
  const dir = resolve(words[0] ?? ".");
  const c = await cliClient(dir);
  if (!c) {
    err(`kmalu plan: no daemon runs for ${dir}. Start one with: kmalu start ${dir}`);
    return 1;
  }
  try {
    const type = sub === "start" ? "plan_start" : "plan_done";
    c.send(sub === "start" ? { type: "plan_start", topic: topic!, ...(file ? { file } : {}) } : { type: "plan_done", ...(force ? { force } : {}) });
    const m = await c.wait((x) => (x.type === "ok" || x.type === "error") && x.re === type, 5000);
    if (m.type === "error") {
      err(`kmalu plan: ${m.message}`);
      return 1;
    }
    if (sub === "done") {
      out(force ? "kmalu: planning mode is off. The plan was dropped." : "kmalu: planning mode is off. The orchestrator starts the work.");
      return 0;
    }
    c.send({ type: "status" });
    const st = await c.wait((x) => x.type === "status", 5000);
    const p = st.type === "status" ? st.planning : undefined;
    out(`kmalu: planning mode is on: ${p?.topic ?? topic}${p ? ` (plan file ${p.file})` : ""}`);
    return 0;
  } catch (e) {
    err(`kmalu plan: ${(e as Error).message}`);
    return 1;
  } finally {
    c.close();
  }
}
