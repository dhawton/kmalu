// The `[web] listen` setting: where the daemon serves the web page.
import { readFileSync } from "node:fs";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 386;
/** With the default `listen`, a port in use moves on to the next one, up to this port. */
export const LAST_FALLBACK_PORT = 395;
export const LAN_ERROR = "LAN listening needs TLS, which comes in a later version.";
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/** Where to listen: the host and the ports to try in order. `fallback`: the default setting (more than one port). */
export interface ListenPlan {
  host: string;
  ports: number[];
  fallback: boolean;
}

/** Parses `"127.0.0.1:386"`, `"[::1]:386"`, `"localhost:0"` or `"off"`. Returns an error text for a bad value. */
export function parseListen(value: string): { host: string; port: number } | "off" | { error: string } {
  if (value === "off") return "off";
  const m = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value.trim());
  if (!m) return { error: 'expected "127.0.0.1:<port>", "[::1]:<port>", "localhost:<port>" or "off"' };
  const host = (m[1] ?? m[2]!).toLowerCase();
  const port = Number(m[3]);
  if (port > 65535) return { error: `port ${port} is out of range (0-65535)` };
  if (!LOOPBACK.has(host)) return { error: LAN_ERROR };
  return { host, port };
}

/** The listen plan for a `[web] listen` value (undefined: the default). Null when the web page is off. */
export function listenPlan(listen: string | undefined): ListenPlan | null {
  if (listen === undefined) {
    const ports: number[] = [];
    for (let p = DEFAULT_PORT; p <= LAST_FALLBACK_PORT; p++) ports.push(p);
    return { host: DEFAULT_HOST, ports, fallback: true };
  }
  const parsed = parseListen(listen);
  if (parsed === "off") return null;
  if ("error" in parsed) throw new Error(`[web] listen: ${parsed.error}`);
  return { host: parsed.host, ports: [parsed.port], fallback: false };
}

/** The host part of the URL the user opens. */
export function urlHost(host: string): string {
  return host === "::1" ? "[::1]" : "localhost";
}

/** The command that lets a normal user open ports from `port` up on Linux. */
export function linuxPortFix(port = DEFAULT_PORT): string {
  return `echo 'net.ipv4.ip_unprivileged_port_start=${port}' | sudo tee /etc/sysctl.d/90-kmalu.conf && sudo sysctl --system`;
}

export interface PortEnv {
  platform: string;
  uid: number;
  /** Linux: the first port a normal user may open (net.ipv4.ip_unprivileged_port_start). */
  unprivilegedStart: number;
}

export function currentPortEnv(): PortEnv {
  let start = 1024;
  try {
    start = Number(readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8").trim()) || 0;
  } catch {
    // not Linux, or no /proc
  }
  return { platform: process.platform, uid: process.getuid?.() ?? -1, unprivilegedStart: start };
}

/** macOS lets a normal user open a port below 1024 only on all addresses (0.0.0.0), never on 127.0.0.1 or ::1. */
export const MACOS_LOW_PORT = "macOS lets only root open a port below 1024 on 127.0.0.1 or ::1. Set a port of 1024 or more in [web] listen";

/** The hint to show when this user cannot open `port` (not root; Linux below the unprivileged start, macOS below 1024). */
export function lowPortHint(port: number, env: PortEnv = currentPortEnv()): string | null {
  if (env.uid === 0 || port === 0) return null;
  if (env.platform === "darwin") return port < 1024 ? `web: ${MACOS_LOW_PORT}.` : null;
  if (env.platform !== "linux" || port >= env.unprivilegedStart) return null;
  return `web: Linux lets only root open port ${port} (ports below ${env.unprivilegedStart}). To allow it, run: ${linuxPortFix(Math.min(port, DEFAULT_PORT))}`;
}
