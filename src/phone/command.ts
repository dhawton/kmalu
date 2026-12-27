// `kmalu pair [dir] [--name <name>]`, `kmalu devices [dir]` and `kmalu devices revoke <name> [dir]` (docs/phone.md).
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { renderUnicodeCompact } from "uqr";
import { holdLock } from "../bus";
import { cliClient } from "../daemon/command";
import type { ClientMessage, DaemonMessage, PhoneEntry } from "../daemon/protocol";
import { Devices } from "./devices";
import { showCode } from "./pair";

type Print = (s: string) => void;

/** A terminal QR code. With `ansi`, light modules print white on black, so it scans on dark and light terminals. */
export function terminalQr(text: string, ansi: boolean): string {
  if (!ansi) return renderUnicodeCompact(text, { border: 2 });
  return renderUnicodeCompact(text, { border: 2, invert: true })
    .split("\n")
    .map((line) => `\x1b[97;40m${line}\x1b[0m`)
    .join("\n");
}

/** Sends one CLI message and waits for its answer (`type` or an `error` for it). */
async function ask(dir: string, cmd: string, msg: ClientMessage, answer: DaemonMessage["type"], err: Print): Promise<DaemonMessage | null> {
  const c = await cliClient(dir);
  if (!c) {
    if (msg.type === "devices_restart" && !msg.allow) {
      err("kmalu devices: no daemon runs. Set [phone] restart = false before starting, or use devices revoke to unpair offline");
    } else err(`kmalu ${cmd}: no daemon runs for ${dir}. Start one with: kmalu start ${dir}`);
    return null;
  }
  try {
    c.send(msg);
    const m = await c.wait((x) => x.type === answer || (x.type === "error" && x.re === msg.type), 5000);
    if (m.type === "error") {
      err(`kmalu ${cmd}: ${m.message}`);
      return null;
    }
    return m;
  } catch (e) {
    err(`kmalu ${cmd}: ${(e as Error).message}`);
    return null;
  } finally {
    c.close();
  }
}

export async function pairMain(args: string[], out: Print, err: Print, o: { tty?: boolean } = {}): Promise<number> {
  let name: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--name" && args[i + 1] !== undefined) name = args[++i];
    else rest.push(args[i]!);
  }
  if (rest.length > 1 || rest.some((a) => a.startsWith("-"))) {
    err("usage: kmalu pair [dir] [--name <name>]");
    return 2;
  }
  const dir = resolve(rest[0] ?? ".");
  const m = await ask(dir, "pair", { type: "phone_pair_code", ...(name !== undefined ? { name } : {}) }, "phone_pair_code", err);
  if (!m || m.type !== "phone_pair_code") return 1;
  out(`Host: https://${m.host}`);
  out(`Code: ${showCode(m.code)}`);
  out(`Name: ${m.name}`);
  out(`The code works once, until ${new Date(m.expires).toLocaleTimeString()}. Scan the QR code in the app, or type the host and code.`);
  out(terminalQr(m.url, o.tty ?? !!process.stdout.isTTY));
  return 0;
}

const when = (iso: string | null | undefined) => (iso ? iso.replace("T", " ").replace(/\.\d+Z$/, "Z") : "never");

function table(rows: PhoneEntry[], expires: boolean): string[] {
  const head = ["name", "created", "last used", ...(expires ? ["expires"] : ["restart"])];
  const cells = rows.map((r) => [r.name, when(r.created), when(r.lastUsed), ...(expires ? [when(r.expires)] : [r.restart === undefined ? "unknown" : r.restart ? "yes" : "no"])]);
  const width = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i]!.length)));
  return [head, ...cells].map((c) => `  ${c.map((v, i) => v.padEnd(width[i]!)).join("  ")}`.trimEnd());
}

/**
 * `kmalu devices revoke` when no daemon runs: edits `.kmalu/devices.json` itself, under the daemon's lock (so no
 * daemon starts meanwhile), with the same atomic write.
 */
function revokeOffline(dir: string, name: string, out: Print, err: Print): number {
  const kmalu = join(dir, ".kmalu");
  const file = join(kmalu, "devices.json");
  if (!existsSync(file)) {
    err(`kmalu devices: no daemon runs for ${dir}, and no phone is paired there`);
    return 1;
  }
  const lock = holdLock(join(kmalu, "daemon.lock"));
  if (!lock) {
    err(`kmalu devices: a daemon is starting or stopping for ${dir}. Try again in a moment`);
    return 1;
  }
  try {
    const r = new Devices(file, { log: err }).revoke(name);
    if (!r) {
      err(`kmalu devices: no passkey or device is named '${name}'`);
      return 1;
    }
    out(`No daemon runs: revoked '${name}' in ${file}: ${r.passkeys.length} passkey(s), ${r.devices.length} device key(s).`);
    return 0;
  } catch (e) {
    err(`kmalu devices: ${(e as Error).message}`);
    return 1;
  } finally {
    lock.release();
  }
}

export async function devicesMain(args: string[], out: Print, err: Print): Promise<number> {
  const usage = "usage: kmalu devices [dir]\n       kmalu devices revoke|allow-restart|deny-restart <name> [dir]";
  if (args[0] === "revoke" || args[0] === "allow-restart" || args[0] === "deny-restart") {
    const [, name, d, ...extra] = args;
    if (!name || extra.length || name.startsWith("-") || d?.startsWith("-")) {
      err(usage);
      return 2;
    }
    const dir = resolve(d ?? ".");
    if (args[0] !== "revoke") {
      const allow = args[0] === "allow-restart";
      const m = await ask(dir, "devices", { type: "devices_restart", name, allow }, "devices_restart", err);
      if (m?.type !== "devices_restart") return 1;
      out(`Restart permission for '${m.name}': ${m.allow ? "allowed (also needs [phone] restart = true)" : "denied"}.`);
      return 0;
    }
    const running = await cliClient(dir);
    if (!running) return revokeOffline(dir, name, out, err);
    running.close();
    const m = await ask(dir, "devices", { type: "devices_revoke", name }, "devices_revoked", err);
    if (!m || m.type !== "devices_revoked") return 1;
    out(`Revoked '${m.name}': ${m.passkeys} passkey(s), ${m.devices} device key(s). Its open sessions are closed.`);
    return 0;
  }
  if (args.length > 1 || args.some((a) => a.startsWith("-"))) {
    err(usage);
    return 2;
  }
  const dir = resolve(args[0] ?? ".");
  const m = await ask(dir, "devices", { type: "devices_list" }, "devices", err);
  if (!m || m.type !== "devices") return 1;
  if (!m.passkeys.length && !m.devices.length) {
    out("No phone is paired. Pair one with: kmalu pair");
    return 0;
  }
  out("Passkeys:");
  out(m.passkeys.length ? table(m.passkeys, false).join("\n") : "  none");
  out("Device keys:");
  out(m.devices.length ? table(m.devices, true).join("\n") : "  none");
  return 0;
}
