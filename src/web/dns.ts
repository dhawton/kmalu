// DNS-01 records are short lived. Keep the record id so cleanup only removes our own TXT value.
import { Resolver } from "node:dns/promises";
import { readFileSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { expandPath } from "../config/load";
import type { AcmeConfig } from "../config/schema";

export type Request = (url: string, init?: RequestInit) => Promise<Response>;
export type Present = (fqdn: string, value: string) => Promise<() => Promise<void>>;

function* parents(name: string) {
  while (name.includes(".")) {
    yield name;
    name = name.slice(name.indexOf(".") + 1);
  }
}

export function cloudflare(token: string, request: Request = fetch): Present {
  async function api(path: string, method: string, body?: object) {
    // Do not surface response bodies, headers or fetch exceptions. They may contain credentials.
    let response: Response;
    try {
      response = await request("https://api.cloudflare.com/client/v4" + path, {
        method, redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
    } catch {
      throw new Error(`Cloudflare ${method} failed`);
    }
    const data = await response.json().catch(() => null) as { success: boolean; result: { id: string } | { id: string }[] } | null;
    if (!response.ok || !data?.success) throw new Error(`Cloudflare ${method} failed (HTTP ${response.status})`);
    return data.result;
  }
  return async (fqdn, value) => {
    for (const name of parents(fqdn.slice("_acme-challenge.".length))) {
      const zones = await api(`/zones?name=${encodeURIComponent(name)}`, "GET");
      if (!Array.isArray(zones) || !zones[0]?.id) continue;
      const path = `/zones/${zones[0].id}/dns_records`;
      const record = await api(path, "POST", { type: "TXT", name: fqdn, content: value, ttl: 60 });
      if (Array.isArray(record) || !record.id) throw new Error("Cloudflare did not return a record id");
      return async () => { await api(`${path}/${record.id}`, "DELETE"); };
    }
    throw new Error(`Cloudflare zone not found for ${fqdn}`);
  };
}

export function dnsProvider(config: AcmeConfig, workspace: string): Present {
  if (config.provider === "exec") {
    const path = expandPath(config.hook!, workspace);
    if (!Bun.which(path)) throw new Error("DNS hook is missing or not executable");
    return async (fqdn, value) => {
      async function run(action: string) {
        const child = Bun.spawn([path, action, fqdn, value], {
          cwd: workspace, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 30_000,
        });
        if (await child.exited !== 0) throw new Error(`DNS hook ${action} failed`);
      }
      try {
        await run("set");
      } catch (e) {
        await run("unset");
        throw e;
      }
      return () => run("unset");
    };
  }
  let token: string | undefined;
  if (config.token_file) {
    const file = expandPath(config.token_file, workspace);
    const stat = statSync(file);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error("Cloudflare token_file must be a regular file with mode 0600");
    token = readFileSync(file, "utf8").trim();
  } else {
    token = process.env[config.token_env!];
  }
  if (!token) throw new Error("Cloudflare token is missing");
  return cloudflare(token);
}

interface Nameserver {
  resolveNs(name: string): Promise<string[]>;
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
  setServers(ips: string[]): void;
  resolveTxt(name: string): Promise<string[][]>;
}
const createResolver = (): Nameserver => new Resolver({ timeout: 3000, tries: 2 });

/** Discover the closest zone, then ask each authority directly, bypassing recursive TXT caches. */
export async function waitForTxt(fqdn: string, value: string, signal: AbortSignal, resolverFactory = createResolver) {
  const resolver = resolverFactory();
  let names: string[] = [];
  for (const domain of parents(fqdn)) {
    signal.throwIfAborted();
    try {
      names = await resolver.resolveNs(domain);
      if (names.length) break;
    } catch (e) {
      if (!["ENODATA", "ENOTFOUND"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
  }
  if (!names.length) throw new Error(`no authoritative nameservers for ${fqdn}`);
  const servers = await Promise.all(names.map(async (name) => {
    const ips = (await Promise.all([resolver.resolve4(name).catch(() => []), resolver.resolve6(name).catch(() => [])])).flat();
    if (!ips.length) throw new Error(`no address for nameserver ${name}`);
    return ips;
  }));
  // A new resolver for each try: a resolver keeps the first "not found" answer, so a reused one never sees the record.
  const ask = (ips: string[]) => {
    const direct = resolverFactory();
    direct.setServers(ips);
    return direct.resolveTxt(fqdn).catch(() => []);
  };
  const deadline = Date.now() + 180_000;
  do {
    signal.throwIfAborted();
    const answers = await Promise.all(servers.map(ask));
    if (answers.every((records) => records.some((parts) => parts.join("") === value))) return;
    await sleep(3000, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(`TXT record not visible on all authoritative nameservers for ${fqdn}`);
}
