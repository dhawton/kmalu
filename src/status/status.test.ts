import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../cli";
import { encode, LineDecoder, PROTOCOL_VERSION, SOCKET_NAME, type ClientMessage } from "../daemon/protocol";
import { FileState, statePath } from "../router";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kmalu-status-"));
  await mkdir(join(dir, ".kmalu"));
  await Bun.write(join(dir, "kmalu.toml"), `
name = "example"
prompt = "AGENTS.md"
providers = ["openai", "openrouter", "opencode-go"]
[open_weights]
route = "openrouter"
[projects.client-a]
folder = "."
`);
});

afterEach(async () => rm(dir, { recursive: true, force: true }));

async function status(...args: string[]) {
  const output: string[] = [];
  const errors: string[] = [];
  const code = await main(["status", dir, ...args], (line) => output.push(line), (line) => errors.push(line));
  expect(errors).toEqual([]);
  expect(code).toBe(0);
  return output.join("\n");
}

test("reports the workspace and saved router state without a daemon", async () => {
  const now = Date.now();
  const spent = new Date(now).toISOString();
  new FileState(statePath(dir)).save({
    openrouterSpent: { at: spent },
    requests: { "grok-4.7": [now - 86_400_000, now - 60_000, now] },
  });
  const result = JSON.parse(await status("--json"));
  expect(result).toMatchObject({
    profile: "example",
    daemonRunning: false,
    agents: [],
    questions: [],
    cooldowns: null,
    openWeights: { route: "opencode-go", projects: { "client-a": "opencode-go" }, openrouterSpent: { at: spent } },
    grokWindows: [{ model: "grok-4.7", used: 2 }],
  });
  expect(result.backends).toContainEqual({ backend: "opencode", provider: "openrouter", ok: false, reason: "out_of_credits" });
  expect(await status()).toContain("Daemon is not running");
});

test("shows the effective orchestrator access, tools by default", async () => {
  expect(JSON.parse(await status("--json")).orchestratorAccess).toBe("tools");
  expect(await status()).toContain("Orchestrator access tools");
  await Bun.write(join(dir, "kmalu.toml"), (await Bun.file(join(dir, "kmalu.toml")).text()) + '\n[orchestrator]\naccess = "full"\n');
  expect(JSON.parse(await status("--json")).orchestratorAccess).toBe("full");
  expect(await status()).toContain("Orchestrator access full");
});

test("handshakes over the daemon socket and reports agents, backends, cooldowns and asks", async () => {
  const seen: ClientMessage[] = [];
  const time = "2030-01-02T03:04:05.000Z";
  const backend = { backend: "codex", provider: "openai", ok: true, remaining: 0, resetsAt: time };
  const cooldown = { model: "sol", provider: "openai", until: time, reason: "rate_limit" };
  const question = { id: "q1", from: "orch", at: time, text: "Continue?", options: ["Yes", "No"] };
  const agent = {
    id: "w1", role: "worker", project: "client-a", state: "working", pending: 0,
    model: { key: "sol", name: "Sol", effort: "high" }, task: "Review changes", lastActivity: time,
  };
  const server = Bun.listen<LineDecoder<ClientMessage>>({
    unix: join(dir, ".kmalu", SOCKET_NAME),
    socket: {
      open(peer) {
        peer.data = new LineDecoder((msg) => {
          seen.push(msg);
          if (msg.type === "hello") {
            peer.write(encode({
              type: "welcome", v: PROTOCOL_VERSION, workspace: dir, profile: "example", pid: 1, owner: "example",
            }));
          }
          if (msg.type === "status") {
            peer.write(JSON.stringify({
              type: "status", agents: [agent], questions: [question], backends: [backend], cooldowns: [cooldown], orchestratorAccess: "full",
              web: "http://localhost:3860",
            }) + "\n");
          }
        });
      },
      data(peer, bytes) { peer.data.push(bytes); },
    },
  });
  try {
    const json = JSON.parse(await status("--json"));
    expect(seen).toEqual([{ type: "hello", v: PROTOCOL_VERSION, client: "cli" }, { type: "status" }]);
    expect(json).toMatchObject({ daemonRunning: true, agents: [agent], cooldowns: [cooldown], questions: [question], web: "http://localhost:3860" });
    expect(json.backends).toContainEqual(backend);
    // The running daemon's mode wins over the file (the file says tools).
    expect(json.orchestratorAccess).toBe("full");
    const human = await status();
    for (const text of ["Review changes", "client-a", "Sol / sol / high", "working", "quota remaining 0",
      `resets ${time}`, `until ${time}`, `last activity ${time}`, "Continue?", "1. Yes", "web: http://localhost:3860"]) {
      expect(human).toContain(text);
    }
  } finally {
    server.stop(true);
  }
});
