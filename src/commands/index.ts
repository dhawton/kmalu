// `kmalu commands`: what the agents ran in a shell. It reads the transcripts in `.kmalu/sessions` (every tool call is
// already there) and counts programs and hosts. The count is rough: a shell script is not parsed in full. The report
// shows program names and host names only; `--show` prints the commands of one program with secrets masked.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { maskSecrets } from "../session/redact";

/** The tool names the backends use for a shell call (Claude, Codex, OpenCode). */
const SHELL_TOOLS = new Set(["Bash", "bash", "commandExecution", "shell", "execute"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
/** Words that only start another command. */
const PREFIXES = new Set(["sudo", "env", "time", "command", "exec", "nohup", "nice", "if", "then", "else", "elif", "do", "while", "until", "!", "{", "("]);
/** A segment that starts with one of these runs no program of its own. */
const SKIP = new Set(["for", "case", "function", "fi", "done", "esac", "}", ")", "select"]);
const OPERATORS = new Set(["&&", "||", ";", "|", "&", "\n", "|&", ";;"]);
/** How many subcommand words to keep. Other programs keep none. */
const DEPTH: Record<string, number> = {
  git: 1, gh: 2, aws: 2, gcloud: 2, az: 2, kubectl: 1, helm: 1, kind: 2, docker: 1, podman: 1, terraform: 1,
  bun: 1, npm: 1, pnpm: 1, yarn: 1, go: 1, cargo: 1, make: 0, systemctl: 1, brew: 1, apt: 1, "apt-get": 1,
  pip: 1, pip3: 1, flutter: 1, dotnet: 1, composer: 1, kmalu: 1, herdr: 2,
};
/** Options that take the next word as their value. */
const VALUE_OPTIONS: Record<string, string[]> = {
  git: ["-C", "-c", "--git-dir", "--work-tree"], gh: ["-R", "--repo"], kubectl: ["-n", "--namespace", "--context", "--kubeconfig"],
  aws: ["--profile", "--region", "--output", "--endpoint-url"], gcloud: ["--project", "--account", "--format"],
  docker: ["-H", "--host", "--context"], helm: ["-n", "--namespace", "--kube-context"], bun: ["--cwd"], npm: ["--prefix"],
  go: ["-C"], cargo: ["--manifest-path"], az: ["--subscription"], terraform: [],
};

/** The shell text of a tool call, or undefined when the call is not a shell call. */
export function shellCommand(name: string, input: unknown): string | undefined {
  if (!SHELL_TOOLS.has(name)) return undefined;
  if (typeof input === "string") return input;
  if (Array.isArray(input) && input.every((x) => typeof x === "string")) return input.join(" ");
  const command = (input as { command?: unknown } | null)?.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((x) => typeof x === "string")) return command.join(" ");
  return undefined;
}

/** Split shell text into words and operators. Quotes and backslashes are honored; `$(...)` stays inside its word. */
export function tokens(script: string): string[] {
  const out: string[] = [];
  let word = "";
  let has = false;
  let depth = 0;
  const push = () => {
    if (has) out.push(word);
    word = "";
    has = false;
  };
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    if (c === "\\") {
      if (script[i + 1] === "\n") i++;
      else if (i + 1 < script.length) {
        word += script[++i];
        has = true;
      }
    } else if (c === "'") {
      const end = script.indexOf("'", i + 1);
      word += script.slice(i + 1, end < 0 ? script.length : end);
      has = true;
      i = end < 0 ? script.length : end;
    } else if (c === '"') {
      has = true;
      for (i++; i < script.length && script[i] !== '"'; i++) {
        if (script[i] === "\\" && i + 1 < script.length) i++;
        word += script[i];
      }
    } else if (c === "$" && script[i + 1] === "(") {
      depth++;
      word += "$(";
      has = true;
      i++;
    } else if (depth > 0) {
      if (c === "(") depth++;
      if (c === ")") depth--;
      word += c;
    } else if (c === "#" && !has) {
      while (i + 1 < script.length && script[i + 1] !== "\n") i++;
    } else if (c === " " || c === "\t") push();
    else if (c === "&" && (/[<>]$/.test(word) || script[i + 1] === ">")) {
      // A redirection such as 2>&1 or &>file, not a background operator.
      word += c;
      has = true;
    } else if (c === "\n" || c === ";" || c === "&" || c === "|") {
      push();
      const two = script.slice(i, i + 2);
      if (two === "&&" || two === "||" || two === "|&" || two === ";;") {
        out.push(two);
        i++;
      } else out.push(c);
    } else {
      word += c;
      has = true;
    }
  }
  push();
  return out;
}

/** Drop here-document bodies: they are data (a script for another program), not commands. */
export function withoutHeredocs(script: string): string {
  if (!script.includes("<<")) return script;
  const out: string[] = [];
  let until: string | undefined;
  for (const line of script.split("\n")) {
    if (until !== undefined) {
      if (line.trim() === until) until = undefined;
      continue;
    }
    out.push(line);
    const m = /<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (m && !/<<</.test(line)) until = m[2];
  }
  return out.join("\n");
}

/** The programs a shell text starts, as "program" or "program subcommand". Rough by design. */
export function programs(script: string, depth = 0): string[] {
  const out: string[] = [];
  script = withoutHeredocs(script);
  let segment: string[] = [];
  const flush = () => {
    const words = segment;
    segment = [];
    let i = 0;
    // Leading assignments, redirections and words such as `sudo` or `then`.
    while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || /^\d*[<>]/.test(words[i]!) || PREFIXES.has(words[i]!))) i++;
    const first = words[i];
    if (!first || SKIP.has(first) || first.startsWith("$") || first.startsWith("-")) return;
    const program = basename(first);
    if (!/^[A-Za-z0-9_.+-]+$/.test(program)) return;
    const rest = words.slice(i + 1);
    if (SHELLS.has(program) && depth < 3) {
      const at = rest.findIndex((w) => /^-[a-z]*c$/.test(w));
      if (at >= 0 && rest[at + 1] !== undefined) {
        out.push(...programs(rest[at + 1]!, depth + 1));
        return;
      }
    }
    if (program === "timeout" || program === "xargs") {
      const at = rest.findIndex((w) => !w.startsWith("-") && !/^\d+[smhd]?$/.test(w));
      if (at >= 0) {
        segment = rest.slice(at);
        flush();
        return;
      }
    }
    const want = program === "docker" && rest.includes("compose") ? 2 : DEPTH[program] ?? 0;
    const sub: string[] = [];
    for (let j = 0; j < rest.length && sub.length < want; j++) {
      const w = rest[j]!;
      if (w.startsWith("-")) {
        if (VALUE_OPTIONS[program]?.includes(w)) j++;
        continue;
      }
      if (!/^[A-Za-z][A-Za-z0-9:_-]*$/.test(w)) break;
      sub.push(w);
    }
    out.push([program, ...sub].join(" "));
  };
  for (const t of tokens(script)) {
    if (OPERATORS.has(t)) flush();
    else segment.push(t);
  }
  flush();
  return out;
}

/** Host names in a shell text: URL hosts, and the target of `ssh` and `scp`. */
export function hosts(script: string): string[] {
  const out = new Set<string>();
  for (const m of script.matchAll(/\bhttps?:\/\/([A-Za-z0-9.-]+)/g)) out.add(m[1]!.toLowerCase());
  for (const m of script.matchAll(/\b(?:ssh|scp)\s+(?:-\S+\s+(?:\d+\s+)?)*(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+\.[A-Za-z0-9.-]+)/g))
    out.add(m[1]!.toLowerCase());
  return [...out];
}

export interface Row {
  name: string;
  calls: number;
  failed: number;
  agents: number;
}
export interface Report {
  dir: string;
  since: string | null;
  agents: number;
  calls: number;
  failed: number;
  programs: Row[];
  hosts: Row[];
  /** With `show`: the calls of that program, oldest first, secrets masked. */
  shown?: { ts: string; agent: string; failed: boolean; command: string }[];
}

export interface Options {
  /** Only calls at or after this time. */
  since?: number;
  agent?: string;
  /** A program name ("aws"), or a program with subcommand ("git push"). */
  show?: string;
}

type Tally = Map<string, { calls: number; failed: number; agents: Set<string> }>;
const rows = (t: Tally): Row[] => [...t].map(([name, v]) => ({ name, calls: v.calls, failed: v.failed, agents: v.agents.size }))
  .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));

/** Read every transcript in `<dir>/.kmalu/sessions`. Throws ENOENT when the folder is missing. */
export function report(dir: string, o: Options = {}): Report {
  const sessions = join(dir, ".kmalu", "sessions");
  const byProgram: Tally = new Map();
  const byHost: Tally = new Map();
  const agents = new Set<string>();
  const shown: NonNullable<Report["shown"]> = [];
  let calls = 0;
  let failed = 0;
  const add = (t: Tally, name: string, agent: string, bad: boolean) => {
    const v = t.get(name) ?? { calls: 0, failed: 0, agents: new Set<string>() };
    v.calls++;
    if (bad) v.failed++;
    v.agents.add(agent);
    t.set(name, v);
  };
  for (const file of readdirSync(sessions).filter((f) => f.endsWith(".jsonl")).sort()) {
    const agent = file.slice(0, -".jsonl".length);
    if (o.agent && agent !== o.agent) continue;
    const pending = new Map<string, { ts: string; command: string }>();
    const done = (id: string, bad: boolean) => {
      const call = pending.get(id);
      if (!call) return;
      pending.delete(id);
      calls++;
      if (bad) failed++;
      agents.add(agent);
      const names = new Set(programs(call.command));
      for (const name of names) add(byProgram, name, agent, bad);
      for (const host of hosts(call.command)) add(byHost, host, agent, bad);
      if (o.show && [...names].some((n) => n === o.show || n.startsWith(o.show + " ")))
        shown.push({ ts: call.ts, agent, failed: bad, command: maskSecrets(call.command) });
    };
    for (const line of readFileSync(join(sessions, file), "utf8").split("\n")) {
      if (!line) continue;
      let e: { ts?: string; type?: string; id?: string; name?: string; input?: unknown; isError?: boolean };
      try {
        e = JSON.parse(line);
      } catch {
        continue; // a torn last line
      }
      if (typeof e.id !== "string") continue;
      if (e.type === "tool_call" && typeof e.name === "string" && typeof e.ts === "string") {
        const command = shellCommand(e.name, e.input);
        if (command !== undefined && (o.since === undefined || Date.parse(e.ts) >= o.since)) pending.set(e.id, { ts: e.ts, command });
      } else if (e.type === "tool_result") done(e.id, !!e.isError);
    }
    // A call with no result yet (a running turn, or a crash): it still ran.
    for (const id of [...pending.keys()]) done(id, false);
  }
  shown.sort((a, b) => a.ts.localeCompare(b.ts));
  return {
    dir, since: o.since === undefined ? null : new Date(o.since).toISOString(), agents: agents.size, calls, failed,
    programs: rows(byProgram), hosts: rows(byHost), ...(o.show ? { shown } : {}),
  };
}

const USAGE = `usage: kmalu commands [dir] [--since 7d|12h|all] [--agent <id>] [--top 40] [--show <program>] [--json]`;

function table(title: string, list: Row[], top: number): string[] {
  if (!list.length) return [];
  const shownRows = list.slice(0, top);
  const width = Math.max(title.length, ...shownRows.map((r) => r.name.length));
  const line = (a: string, b: string, c: string, d: string) => `${a.padEnd(width)}  ${b.padStart(6)}  ${c.padStart(6)}  ${d.padStart(6)}`;
  return ["", line(title, "calls", "failed", "agents"), ...shownRows.map((r) => line(r.name, String(r.calls), String(r.failed), String(r.agents))),
    ...(list.length > top ? [`(${list.length - top} more: use --top ${list.length})`] : [])];
}

export function commandsMain(args: string[], out = console.log, err = console.error, now: () => number = Date.now): number {
  let dir = ".";
  let since: number | undefined = now() - 7 * 86_400_000;
  let label = "the last 7 days";
  let top = 40;
  let json = false;
  const o: Options = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => args[++i];
    if (a === "--json") json = true;
    else if (a === "--agent") o.agent = value();
    else if (a === "--show") o.show = value();
    else if (a === "--top") top = Number(value());
    else if (a === "--since") {
      const v = value() ?? "";
      const m = /^([1-9]\d*)([dh])$/.exec(v);
      if (v === "all") [since, label] = [undefined, "all time"];
      else if (m) [since, label] = [now() - Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000), `the last ${m[1]} ${m[2] === "d" ? "days" : "hours"}`];
      else {
        err(USAGE);
        return 2;
      }
    } else if (a.startsWith("-")) {
      err(USAGE);
      return 2;
    } else dir = a;
  }
  if (!Number.isInteger(top) || top < 1 || (o.agent === undefined && args.includes("--agent")) || (o.show === undefined && args.includes("--show"))) {
    err(USAGE);
    return 2;
  }
  let r: Report;
  try {
    r = report(resolve(dir), { ...o, ...(since === undefined ? {} : { since }) });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    err(`kmalu commands: no transcripts in ${join(resolve(dir), ".kmalu", "sessions")}`);
    return 1;
  }
  if (json) {
    out(JSON.stringify(r, null, 2));
    return 0;
  }
  out(`kmalu commands: ${r.dir}, ${label}${o.agent ? `, agent ${o.agent}` : ""}: ${r.calls} shell calls by ${r.agents} agent${r.agents === 1 ? "" : "s"} (${r.failed} failed)`);
  if (r.shown) {
    for (const s of r.shown) out(`${s.ts} ${s.agent}${s.failed ? " FAILED" : ""}  ${s.command.replace(/\s+/g, " ").slice(0, 300)}`);
    if (!r.shown.length) out(`no call of "${o.show}"`);
    return 0;
  }
  for (const l of [...table("program", r.programs, top), ...table("host in a command", r.hosts, top)]) out(l);
  return 0;
}
