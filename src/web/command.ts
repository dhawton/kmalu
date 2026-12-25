// `kmalu web [dir] [--no-open]`: a one-time login link for the web page, opened in the browser.
import { resolve } from "node:path";
import { certificateNotes } from "./tls";
import { cliClient } from "../daemon/command";

type Print = (s: string) => void;

/** The command that opens a URL here, or null (no desktop: print only). */
export function openCommand(url: string, platform = process.platform, env: Record<string, string | undefined> = process.env): string[] | null {
  if (platform === "darwin") return ["open", url];
  if (platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY)) return ["xdg-open", url];
  return null;
}

export async function webMain(args: string[], out: Print, err: Print, o: { open?: (cmd: string[]) => void } = {}): Promise<number> {
  const noOpen = args.includes("--no-open");
  const rest = args.filter((a) => a !== "--no-open");
  if (rest.length > 1 || rest.some((a) => a.startsWith("-"))) {
    err("usage: kmalu web [dir] [--no-open]");
    return 2;
  }
  const dir = resolve(rest[0] ?? ".");
  const c = await cliClient(dir);
  if (!c) {
    err(`kmalu web: no daemon runs for ${dir}. Start one with: kmalu start ${dir}`);
    return 1;
  }
  try {
    c.send({ type: "web_login" });
    const m = await c.wait((x) => x.type === "web_login" || (x.type === "error" && x.re === "web_login"), 5000);
    if (m.type === "error") {
      err(`kmalu web: ${m.message}`);
      return 1;
    }
    if (m.type !== "web_login") return 1;
    out(m.url);
    if (m.wildcard) out(`Use a DNS name under ${m.wildcard} that points to this machine. Replace the first label if needed.`);
    if (m.certificate) for (const note of certificateNotes(m.certificate)) out(note);
    if (m.alternatives?.length) out(`Other addresses: ${m.alternatives.join(", ")}`);
    const cmd = noOpen ? null : openCommand(m.url);
    if (cmd) {
      try {
        (o.open ?? ((x) => Bun.spawn(x, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref()))(cmd);
      } catch {
        // no browser opener: the link is printed
      }
    }
    return 0;
  } catch (e) {
    err(`kmalu web: ${(e as Error).message}`);
    return 1;
  } finally {
    c.close();
  }
}
