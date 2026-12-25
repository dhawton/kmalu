// The `[web] listen` setting: where the daemon serves the web page.
import { readFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { canonicalIP, isLoopback } from "./ip";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 3860;
/** With the default `listen`, a port in use moves on to the next one, up to this port. */
export const LAST_FALLBACK_PORT = 3869;
export const LOOPBACK = ["localhost", "127.0.0.1", "::1"];

/** Where to listen: the host and the ports to try in order. `fallback`: the default setting (more than one port). */
export interface ListenPlan {
  host: string;
  ports: number[];
  fallback: boolean;
}

/** Parses `"127.0.0.1:3860"`, `"[::1]:3860"`, `"localhost:0"` or `"off"`. Returns an error text for a bad value. */
export function parseListen(value: string): { host: string; port: number } | "off" | { error: string } {
  if (value === "off") return "off";
  const m = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value.trim());
  if (!m) return { error: 'expected "IPv4:<port>", "[IPv6]:<port>", "localhost:<port>" or "off"' };
  const host = (m[1] ?? m[2]!).toLowerCase();
  const port = Number(m[3]);
  if (port > 65535) return { error: `port ${port} is out of range (0-65535)` };
  if (!m[1] && host === "localhost") return { host, port };
  const ip = canonicalIP(host);
  if (!ip || !!m[1] !== host.includes(":")) return { error: "expected an IP address or localhost" };
  return { host: ip, port };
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

export function bracket(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/** One snapshot for the login URL, Host checks and certificate. */
export function webNames(host: string, names: string[] = []) {
  if (isLoopback(host)) {
    const primary = host === DEFAULT_HOST ? "localhost" : host;
    return { primary, hosts: [...new Set([...LOOPBACK, host])], sans: [] };
  }
  const name = hostname().toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9._-]+$/.test(name)) throw new Error("invalid machine hostname");
  const local = name.endsWith(".local") ? name : `${name}.local`;
  const wildcard = host === "0.0.0.0" || host === "::";
  const hosts = new Set([...LOOPBACK, name, local, ...names]);
  if (!wildcard) hosts.add(host);
  const specific = [...hosts];
  for (const nic of Object.values(networkInterfaces()).flat()) {
    if (!nic || nic.internal) continue;
    const ip = canonicalIP(nic.address.split("%")[0]!);
    if (ip) hosts.add(ip);
  }
  const primary = names[0]?.replace(/^\*\./, "kmalu.") ?? (wildcard ? local : host);
  return { primary, hosts: [...hosts], sans: wildcard ? [...hosts] : specific };
}

/** Only a single DNS label may replace a wildcard. Include the port in the comparison. */
export function acceptsHost(hosts: string[], host: string, port: number, tls: boolean) {
  const authority = tls && port === 443 && !host.endsWith(":443") ? `${host}:443` : host;
  return hosts.some((name) => {
    const expected = `${bracket(name)}:${port}`;
    if (!name.startsWith("*.")) return authority === expected;
    const suffix = expected.slice(1);
    return authority.endsWith(suffix) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(authority.slice(0, -suffix.length));
  });
}

/** The command that lets a normal user open ports from `port` up on Linux. */
export function linuxPortFix(port: number): string {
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
  return `web: Linux lets only root open port ${port} (ports below ${env.unprivilegedStart}). To allow it, run: ${linuxPortFix(port)}`;
}
