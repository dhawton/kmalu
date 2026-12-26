// The `kmalu view` command: arguments, logo, raw keyboard, exit code.
import { resolve } from "node:path";
import { viewerCheck } from "../upgrade-check";
import { logoText, stdoutLogoEnv } from "./logo";
import { startView } from "./view";

export const VIEW_USAGE = "kmalu view <agent> [--dir <workspace>]   (agent: orchestrator, or a worker id)";

export function interactiveView(stdinTTY: boolean, stdoutTTY: boolean, env: Record<string, string | undefined>): boolean {
  return stdinTTY && stdoutTTY && env.TERM !== "dumb" && !env.NO_COLOR;
}

export function animateIdle(isTTY: boolean, env: Record<string, string | undefined>): boolean {
  // Use a static ASCII label for plain output. Accept a per-view opt-out and shell-wide preferences.
  return isTTY && env.TERM !== "dumb" && !env.NO_COLOR && !env.NO_ANIMATION &&
    !env.REDUCE_MOTION && !env.KMALU_REDUCE_MOTION;
}

/** OSC 8 hyperlinks only on a terminal that shows styled output: a TTY, no NO_COLOR, not TERM=dumb. */
export function hyperlinks(isTTY: boolean, env: Record<string, string | undefined>): boolean {
  return isTTY && env.TERM !== "dumb" && !env.NO_COLOR;
}

export function parseViewArgs(args: string[]): { agent: string; dir: string } | null {
  let dir = ".";
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dir") {
      const v = args[++i];
      if (!v) return null;
      dir = v;
    } else rest.push(args[i]!);
  }
  if (rest.length !== 1) return null;
  return { agent: rest[0]!, dir: resolve(dir) };
}

export async function viewMain(args: string[], err = console.error, o: { banner?: string | null } = {}): Promise<number> {
  const p = parseViewArgs(args);
  if (!p) {
    err(`usage: ${VIEW_USAGE}`);
    return 2;
  }
  const env = stdoutLogoEnv();
  const tty = !!process.stdin.isTTY;
  // start prints its own banner on the main screen. Keep a copy in alternate history.
  const logo = logoText({ ...env, rows: Math.max(28, env.rows), noColor: false });
  const v = await startView({
    ...p,
    checkUpdate: viewerCheck(interactiveView(tty, env.isTTY, process.env)),
    banner: o.banner ?? (env.noColor && logo ? Bun.stripANSI(logo) : logo),
    out: {
      write: s => void process.stdout.write(s),
      get columns() { return process.stdout.columns ?? 80; },
      get rows() { return process.stdout.rows ?? 24; },
      color: !env.noColor && env.isTTY,
      animateIdle: animateIdle(env.isTTY, process.env),
      links: !env.noColor && hyperlinks(env.isTTY, process.env),
    },
  });
  if ("error" in v) {
    err(v.error);
    return 1;
  }
  const raw = !!process.stdin.isRaw;
  const data = (d: string) => v.key(d);
  const cleanup = () => {
    v.close();
    if (tty) process.stdin.setRawMode(raw);
    process.stdin.off("data", data).off("end", v.close).pause();
    process.stdout.off("resize", v.resize);
    process.off("exit", cleanup);
    for (const signal of signals) process.off(signal, v.close);
  };
  const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
  process.once("exit", cleanup);
  for (const signal of signals) process.once(signal, v.close);
  try {
    if (tty) process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", data).once("end", v.close).resume();
    process.stdout.on("resize", v.resize);
    return await v.done;
  } finally {
    cleanup();
  }
}
