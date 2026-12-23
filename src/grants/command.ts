import { closeSync, openSync, readSync } from "node:fs";
import { isatty } from "node:tty";
import { resolve } from "node:path";
import { SOCKET_ENV, TOKEN_ENV, TOKEN_FILE_ENV } from "../daemon/relay";
import { cliClient } from "../daemon/command";
import { duration, grantName, TASK_ID } from "./policy";
import type { GrantRequest } from "./service";

type Print = (line: string) => void;

/** A guard against accidental use from a model or script. Same-account shells are trusted. */
export function requireTerminal(stdin: boolean, stdout: boolean, env: NodeJS.ProcessEnv) {
  for (const name of ["KMALU_AGENT", "KMALU_ROLE", SOCKET_ENV, TOKEN_ENV, TOKEN_FILE_ENV]) {
    if (env[name] !== undefined) throw Error(`refusing permission changes with ${name} set`);
  }
  if (!stdin || !stdout) throw Error("stdin and stdout must both be TTYs");
}

function readTerminal(): string {
  const fd = openSync("/dev/tty", "r");
  try {
    if (!isatty(fd)) throw Error("not a terminal");
    // All valid replies fit comfortably. Reject EOF, partial lines and excess input.
    const buf = Buffer.alloc(128);
    const count = readSync(fd, buf, 0, buf.length, null);
    return buf.toString("utf8", 0, count);
  } finally {
    closeSync(fd);
  }
}

export function confirmAction(action: string, reply: string, out: Print, read = readTerminal) {
  out(`${action}\nType "${reply}" to confirm:`);
  let line: string;
  try {
    line = read();
  } catch {
    throw Error("cannot read confirmation from /dev/tty");
  }
  if (line !== reply + "\n" && line !== reply + "\r\n") throw Error("confirmation failed");
}

function parse(type: GrantRequest["type"], args: string[]): { request: GrantRequest; dir: string } {
  const rest = [...args];
  let request: GrantRequest;
  if (type === "grants") request = { type };
  else {
    const task = rest.shift();
    const grant = rest.shift();
    if (!task || !TASK_ID.test(task) || !grant) throw Error("expected a task id and grant");
    if (type !== "revoke" || grant !== "all") grantName(grant, false, false);
    if (type === "grant" && rest[0] === "--for") {
      rest.shift();
      const value = rest.shift();
      if (!value) throw Error("--for requires a duration");
      duration(value);
      request = { type, task, grant, for: value };
    } else request = { type, task, grant };
  }
  if (rest.length > 1 || rest[0]?.startsWith("-")) throw Error("unexpected arguments");
  return { request, dir: resolve(rest[0] ?? ".") };
}

export async function grantsMain(type: GrantRequest["type"], args: string[], out: Print, err: Print) {
  try {
    const { request, dir } = parse(type, args);
    if (type !== "grants") requireTerminal(!!process.stdin.isTTY, !!process.stdout.isTTY, process.env);
    const client = await cliClient(dir);
    if (!client) throw Error(`no daemon runs for ${dir}`);
    try {
      client.send(request);
      if (request.type !== "grants") {
        const prompt = await client.wait(m => m.type === "grant_prompt" || m.type === "error");
        if (prompt.type === "error") throw Error(prompt.message);
        if (prompt.type !== "grant_prompt") throw Error("missing confirmation prompt");
        confirmAction(prompt.action, `${request.type} ${request.task} ${request.grant.split(":")[0]}`, out);
        client.send({ type: "grant_confirm", id: prompt.id });
      }
      const result = await client.wait(m => m.type === "grant_result" || m.type === "error");
      if (result.type === "error") throw Error(result.message);
      if (result.type !== "grant_result") throw Error("unexpected daemon response");
      out(result.text);
      return 0;
    } finally {
      client.close();
    }
  } catch (e) {
    err(`kmalu ${type}: ${(e as Error).message}`);
    return 1;
  }
}
