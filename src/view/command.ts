// The `kmalu view` command: arguments, logo, raw keyboard, exit code.
import { resolve } from "node:path";
import { logoText, stdoutLogoEnv } from "./logo";
import { startView } from "./view";

export const VIEW_USAGE = "kmalu view <agent> [--dir <workspace>]   (agent: orchestrator, or a worker id)";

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

/** `banner`: text to print first; default the logo. `kmalu start` prints the logo itself and passes null. */
export async function viewMain(args: string[], err = console.error, o: { banner?: string | null } = {}): Promise<number> {
  const p = parseViewArgs(args);
  if (!p) {
    err(`usage: ${VIEW_USAGE}`);
    return 2;
  }
  const tty = !!process.stdin.isTTY;
  const v = await startView({
    ...p,
    banner: o.banner === undefined ? logoText(stdoutLogoEnv()) : o.banner,
    out: { write: (s) => void process.stdout.write(s), get columns() { return process.stdout.columns ?? 80; }, color: !process.env.NO_COLOR && !!process.stdout.isTTY },
  });
  if ("error" in v) {
    err(v.error);
    return 1;
  }
  if (tty) process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => v.key(String(d)));
  process.stdin.on("end", () => v.close());
  process.stdin.resume();
  const code = await v.done;
  if (tty) process.stdin.setRawMode(false);
  process.stdin.pause();
  return code;
}
