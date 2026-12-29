import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandsMain, hosts, programs, report, shellCommand, tokens } from "./index";

describe("shell text", () => {
  test("shellCommand reads each backend's shape", () => {
    expect(shellCommand("Bash", { command: "ls", description: "x" })).toBe("ls");
    expect(shellCommand("commandExecution", "/bin/bash -lc 'ls'")).toBe("/bin/bash -lc 'ls'");
    expect(shellCommand("commandExecution", ["git", "status"])).toBe("git status");
    expect(shellCommand("Read", { file_path: "/a" })).toBeUndefined();
    expect(shellCommand("ship", { command: "x" })).toBeUndefined();
  });

  test("tokens keep quotes together and split operators", () => {
    expect(tokens(`a "b c" 'd;e' && f|g`)).toEqual(["a", "b c", "d;e", "&&", "f", "|", "g"]);
    expect(tokens("echo $(git rev-parse HEAD; date) ; x")).toEqual(["echo", "$(git rev-parse HEAD; date)", ";", "x"]);
    expect(tokens("ls # a comment; rm x\npwd")).toEqual(["ls", "\n", "pwd"]);
  });

  test("programs: subcommands, option values, prefixes", () => {
    expect(programs("git -C /repo status --porcelain && git push origin x")).toEqual(["git status", "git push"]);
    expect(programs("FOO=1 sudo aws --profile p s3 ls s3://bucket | head -3")).toEqual(["aws s3 ls", "head"]);
    expect(programs("gh pr create --title t; kubectl -n ns get pods")).toEqual(["gh pr create", "kubectl get"]);
    expect(programs("docker compose up -d; docker ps")).toEqual(["docker compose up", "docker ps"]);
    expect(programs("/usr/local/bin/bun test src 2>&1 | tail -5")).toEqual(["bun test", "tail"]);
    expect(programs("cd /x && ./scripts/run.sh --flag")).toEqual(["cd", "run.sh"]);
    expect(programs("timeout 30 curl -s https://example.org")).toEqual(["curl"]);
  });

  test("programs: a shell with -c is opened; keywords are skipped", () => {
    expect(programs(`/opt/homebrew/bin/bash -lc "cd /x && git status"`)).toEqual(["cd", "git status"]);
    expect(programs("if test -f a; then cat a; fi")).toEqual(["test", "cat"]);
    expect(programs("for f in a b; do rm $f; done")).toEqual(["rm"]);
  });

  test("programs: here-document bodies and odd words are not commands", () => {
    expect(programs("python3 - <<'PY'\nimport os\nprint(os.getcwd())\nPY\ngit status")).toEqual(["python3", "git status"]);
    expect(programs("cat > f.txt <<EOF\nrm -rf x\nEOF")).toEqual(["cat"]);
    expect(programs("open(p,w).write(s); ls")).toEqual(["ls"]);
  });

  test("hosts: URLs and ssh targets", () => {
    expect(hosts("curl -s https://API.example.org/v1 && ssh -p 22 me@box.example.net ls").sort()).toEqual(["api.example.org", "box.example.net"]);
    expect(hosts("echo hello")).toEqual([]);
  });
});

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "kmalu-commands-"));
  const sessions = join(dir, ".kmalu", "sessions");
  mkdirSync(sessions, { recursive: true });
  const write = (agent: string, entries: object[]) => writeFileSync(join(sessions, `${agent}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n{torn");
  write("w1", [
    { ts: "2026-01-10T10:00:00.000Z", type: "tool_call", id: "a", name: "Bash", input: { command: "git status && curl https://example.org/x" } },
    { ts: "2026-01-10T10:00:01.000Z", type: "tool_result", id: "a", output: "ok" },
    { ts: "2026-01-10T10:01:00.000Z", type: "tool_call", id: "b", name: "Bash", input: { command: "aws s3 ls --token API_TOKEN=abcdefgh12345678" } },
    { ts: "2026-01-10T10:01:01.000Z", type: "tool_result", id: "b", output: "denied", isError: true },
    { ts: "2026-01-10T10:02:00.000Z", type: "tool_call", id: "c", name: "ship", input: { title: "t" } },
    { ts: "2026-01-01T10:00:00.000Z", type: "tool_call", id: "old", name: "Bash", input: { command: "make" } },
  ]);
  write("w2", [
    { ts: "2026-01-10T11:00:00.000Z", type: "tool_call", id: "a", name: "commandExecution", input: "/bin/bash -lc 'git status'" },
  ]);
  return dir;
}
const now = () => Date.parse("2026-01-11T00:00:00.000Z");

describe("report", () => {
  test("counts programs, hosts, failures and agents inside the window", () => {
    const r = report(workspace(), { since: now() - 7 * 86_400_000 });
    expect(r).toMatchObject({ agents: 2, calls: 3, failed: 1 });
    expect(r.programs).toEqual([
      { name: "git status", calls: 2, failed: 0, agents: 2 },
      { name: "aws s3 ls", calls: 1, failed: 1, agents: 1 },
      { name: "curl", calls: 1, failed: 0, agents: 1 },
    ]);
    expect(r.hosts).toEqual([{ name: "example.org", calls: 1, failed: 0, agents: 1 }]);
  });

  test("no window reads everything; agent filter", () => {
    expect(report(workspace()).calls).toBe(4);
    expect(report(workspace(), { agent: "w2" })).toMatchObject({ agents: 1, calls: 1 });
  });

  test("--show masks secrets", () => {
    const r = report(workspace(), { show: "aws" });
    expect(r.shown).toHaveLength(1);
    expect(r.shown![0]!.command).not.toContain("abcdefgh12345678");
    expect(r.shown![0]).toMatchObject({ agent: "w1", failed: true });
  });
});

describe("kmalu commands", () => {
  const run = (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = commandsMain(args, (l) => out.push(l), (l) => err.push(l), now);
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  test("prints the tables", () => {
    const r = run([workspace()]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("the last 7 days: 3 shell calls by 2 agents (1 failed)");
    expect(r.out).toMatch(/git status\s+2\s+0\s+2/);
    expect(r.out).toMatch(/example\.org\s+1\s+0\s+1/);
    expect(r.out).not.toContain("abcdefgh12345678");
  });

  test("--since all, --json, --show", () => {
    const dir = workspace();
    expect(run([dir, "--since", "all"]).out).toContain("all time: 4 shell calls");
    expect(JSON.parse(run([dir, "--json"]).out).calls).toBe(3);
    const shown = run([dir, "--show", "git status"]);
    expect(shown.out).toContain("w2  /bin/bash -lc 'git status'");
    expect(run([dir, "--show", "kind"]).out).toContain('no call of "kind"');
  });

  test("bad input", () => {
    expect(run(["--since", "soon"]).code).toBe(2);
    expect(run(["--top", "0"]).code).toBe(2);
    expect(run(["--wat"]).code).toBe(2);
    const missing = run([mkdtempSync(join(tmpdir(), "kmalu-none-"))]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("no transcripts in");
  });
});
