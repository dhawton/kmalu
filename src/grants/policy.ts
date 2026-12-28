import { realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, isAbsolute } from "node:path";
import type { WorkerAccess } from "../backend/process";

export const TASK_ID = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const DAY = 86_400_000;
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

export interface Grant {
  name: string;
  issued: number;
  expires: number;
}

export function duration(value: string = "2h"): number {
  const match = typeof value === "string" && /^([1-9]\d*)([smh])$/.exec(value);
  const ms = match && Number(match[1]) * (match[2] === "h" ? 3600000 : match[2] === "m" ? 60000 : 1000);
  if (!ms || ms > DAY) throw Error("use a positive duration such as 30m or 2h, at most 24h");
  return ms;
}

function checkPath(path: string) {
  // A sandbox rule must refer to one literal folder. Avoid glob expansion and root aliases.
  if (!isAbsolute(path) || !path.split("/").some(Boolean) || path.split("/").some(p => p === ".." || p === ".")
    || /[*?\[\]{}\\]/.test(path) || unsafe.test(path))
    throw Error("expected an absolute, non-root folder without wildcards or traversal");
}

// Compare filesystem identities along canonical paths. This also covers case-insensitive
// aliases and avoids treating a sibling such as ".kmalu-cache" as a descendant.
function contains(parent: string, child: string): boolean {
  const target = statSync(parent);
  for (let path = child; ; path = dirname(path)) {
    const current = statSync(path);
    if (target.dev === current.dev && target.ino === current.ino) return true;
    if (dirname(path) === path) return false;
  }
}

/** With `controls` false: syntax checks only. Else the daemon resolves and checks the actual destination. */
export function grantName(value: string, readOnly: boolean, controls: readonly string[] | false = []): string {
  if (typeof value !== "string" || unsafe.test(value)) throw Error("invalid grant");
  if (readOnly && (value === "admin" || value.startsWith("write:"))) throw Error("read-only task refuses admin and write grants");
  if (value === "admin") return value;
  if (value.startsWith("host:")) {
    const host = value.slice(5);
    if (host.length > 253 || host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
      || (/^[\d.]+$/.test(host) && !isIP(host))) throw Error("expected one host name without a wildcard, port or scheme");
    return value.toLowerCase();
  }
  if (!value.startsWith("write:") && !value.startsWith("socket:")) throw Error("expected admin, write:<folder>, host:<name> or socket:<folder>");
  const prefix = value.slice(0, value.indexOf(":") + 1);
  const path = value.slice(prefix.length);
  checkPath(path);
  if (controls === false) return value;
  const real = realpathSync(path);
  checkPath(real);
  if (!statSync(real).isDirectory()) throw Error("expected an existing folder");
  for (const dir of controls) {
    const control = realpathSync(dir);
    if (contains(control, real) || contains(real, control)) throw Error("folder overlaps kmalu daemon controls");
  }
  return prefix + real;
}

/** Recheck saved paths too. A missing or redirected destination loses its grant. */
export function active(g: Grant, readOnly: boolean, now: number, controls: readonly string[] = []): boolean {
  try {
    return Number.isSafeInteger(g.issued) && Number.isSafeInteger(g.expires) &&
      g.issued <= now && now < g.expires && g.expires - g.issued <= DAY && grantName(g.name, readOnly, controls) === g.name;
  } catch {
    return false;
  }
}

export function workerPolicy(base: WorkerAccess, grants: Grant[]): WorkerAccess {
  if (!grants.length) return base;
  const policy = { ...base };
  for (const { name } of grants) {
    if (name === "admin" && !base.readOnly) {
      policy.admin = true;
      policy.sandbox = "off";
    } else if (name.startsWith("write:") && !base.readOnly) policy.writable = [...(policy.writable ?? []), name.slice(6)];
    else if (name.startsWith("host:")) policy.hosts = [...(policy.hosts ?? []), name.slice(5)];
    else if (name.startsWith("socket:")) policy.sockets = [...(policy.sockets ?? []), name.slice(7)];
  }
  return policy;
}

export function scope(name: string) {
  if (name === "admin") return "unsandboxed worker (Codex already has full access)";
  if (name.startsWith("write:")) return "extra writable folder for fenced Claude and OpenCode (Codex already has full access)";
  return "extra " + (name.startsWith("host:") ? "host" : "Unix socket folder") + " for fenced Claude only (no selective support on Codex or OpenCode)";
}

export function grantCommand(action: "grant" | "revoke", task: string, name: string, dir: string, period = "2h") {
  if (!TASK_ID.test(task) || unsafe.test(dir) || unsafe.test(name)) throw Error("unsafe task, grant or workspace");
  const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
  const time = action === "grant" ? " --for " + period : "";
  return `kmalu ${action} ${quote(task)} ${quote(name)}${time} ${quote(dir)}`;
}

/** A worker's reason shows to the owner. Keep it on one plain line. */
export function plainReason(why: string): string {
  if (typeof why !== "string" || unsafe.test(why) || !why.trim()) throw Error("use a plain, single-line reason");
  return why.trim();
}

/** Host and socket grants need selective sandbox support. Only Claude has it. */
export function inactiveOn(name: string, backend: string | undefined): string | undefined {
  if ((name.startsWith("socket:") || name.startsWith("host:")) && backend && backend !== "claude") {
    return `Inactive on the current backend (${backend})`;
  }
}
