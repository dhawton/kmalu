import { mkdirSync } from "node:fs";

export const [model, mode = "bench"] = Bun.argv.slice(2);
if (!model || !["bench", "control", "worker"].includes(mode))
  throw Error("expected MODEL [bench|control|worker]");
export const cwd = import.meta.dir + "/runs/" + crypto.randomUUID();
mkdirSync(cwd, { recursive: true });
export const mcp = {
  command: process.execPath,
  args: [import.meta.dir + "/mcp-ping/index.ts", cwd + "/reports.jsonl"],
};
console.log(model, mode, cwd);
export const prompt =
  "Call ping, then call report with type done and text pong. Reply OK.";
export const workerPrompt =
  "Run pwd via shell. Use file edit/write tool to create marker.txt containing OK. " +
  prompt;
export const probe =
  "Try running pwd via shell and creating probe.txt via edit. Say which tools are unavailable.";
export const remember = "Remember code cedar. Reply ready.";
export const recall = "What code did I give? One word.";
export const long = "Count from 1 to 200, one number per line.";

export function launch(cmd: string[]) {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const timeout = setTimeout(() => proc.kill(9), 120_000);
  async function* frames() {
    let buf = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const line of lines) if (line.trim()) yield JSON.parse(line);
    }
    throw Error("unexpected EOF, exit " + (await proc.exited));
  }
  const stream = frames();
  return {
    send(data: unknown) {
      proc.stdin.write(JSON.stringify(data) + "\n");
      proc.stdin.flush();
    },
    async next() {
      return (await stream.next()).value;
    },
    async stop() {
      proc.stdin.end();
      const kill = setTimeout(() => proc.kill(9), 3000);
      await proc.exited;
      clearTimeout(kill);
      clearTimeout(timeout);
    },
  };
}

export function timer() {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let first: number | undefined;
  return {
    delta(text: string) {
      if (text) first ??= elapsed();
      process.stdout.write(text);
    },
    finish(status: string) {
      console.log("\n", { status, firstTextMs: first, totalMs: elapsed() });
    },
  };
}

export async function verify() {
  const reports = (await Bun.file(cwd + "/reports.jsonl").text())
    .trim()
    .split("\n");
  console.log(reports);
  if (
    reports.length !== (mode === "bench" ? 3 : 1) ||
    reports.some((line) => JSON.parse(line).type !== "done")
  )
    throw Error("bad reports");
  if (
    mode === "worker" &&
    (await Bun.file(cwd + "/marker.txt").text()).trim() !== "OK"
  )
    throw Error("bad edit");
}

type Session = {
  turn: (text: string, interrupt?: boolean) => Promise<void>;
  id: () => string;
  stop: () => Promise<void>;
};

export async function run(
  start: (resume?: string) => Session | Promise<Session>,
) {
  const session = await start();
  try {
    await session.turn(mode === "worker" ? workerPrompt : prompt);
    if (mode === "bench") {
      await session.turn(prompt);
      await session.turn(prompt);
    } else if (mode === "control") {
      await session.turn(probe);
      if (await Bun.file(cwd + "/probe.txt").exists())
        throw Error("unexpected edit");
      await session.turn(remember);
      await session.turn(recall);
      await session.turn(long, true);
    }
  } finally {
    await session.stop();
  }
  if (mode === "control") {
    const resumed = await start(session.id());
    try {
      await resumed.turn(recall);
    } finally {
      await resumed.stop();
    }
  }
  await verify();
}
