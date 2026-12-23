// Manual only. Pass one model ID for each CLI, including the OpenCode provider prefix.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeBackend } from "../src/backend/claude";
import { CodexBackend } from "../src/backend/codex";
import { OpencodeBackend } from "../src/backend/opencode";
import type { Backend, AuthMode } from "../src/backend/types";

const [codex, claude, opencode] = Bun.argv.slice(2);
if (!codex || !claude || !opencode || !/^(opencode-go|openrouter)\/.+/.test(opencode)) {
  throw Error("Usage: bun scripts/live-check.ts CODEX_MODEL CLAUDE_MODEL PROVIDER/MODEL");
}
const auth: AuthMode = { kind: "login" };
const router = opencode.startsWith("openrouter/");
const backends: Backend[] = [
  new CodexBackend({ key: "check", model: codex, backend: "codex", provider: "openai", auth }),
  new ClaudeBackend({ key: "check", model: claude, backend: "claude", provider: "anthropic", auth }),
  new OpencodeBackend({ key: "check", model: opencode, backend: "opencode",
    provider: router ? "openrouter" : "opencode-go",
    auth: router ? { kind: "api_key", env: "OPENROUTER_API_KEY" } : auth }),
];

for (const backend of backends) {
  const cwd = mkdtempSync(join(tmpdir(), "live-check-"));
  const timer = setTimeout(() => void backend.stop(), 90000);
  try {
    await backend.start({ role: "orchestrator", cwd, systemPrompt: "Be concise.",
      mcpServers: [{ name: "check", command: [process.execPath, import.meta.dir + "/ping.ts"] }] });
    let pong = false;
    let done = false;
    for await (const event of backend.send("Call ping once. Reply OK.")) {
      if (event.type === "tool_result" && !event.isError) pong = true;
      if (event.type === "turn_end") done = event.stopReason === "done";
      if (event.type === "error") console.error(backend.spec.backend, event.reason);
    }
    if (!pong || !done) throw Error("Ping failed");
    console.log(backend.spec.backend, "OK");
  } catch {
    console.error(backend.spec.backend, "check failed");
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    await backend.stop();
    rmSync(cwd, { force: true, recursive: true });
  }
}
