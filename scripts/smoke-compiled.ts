// Builds the standalone binary and checks it can start a daemon, report status and stop.
// No model is called: the orchestrator only starts a backend when it gets input.
// Usage: bun scripts/smoke-compiled.ts [path-to-binary]   (builds one into a temp folder when no path is given)
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "kmalu-smoke-"));
let bin = Bun.argv[2] ? resolve(Bun.argv[2]) : undefined;
if (!bin) {
  bin = join(root, "kmalu");
  if (!Bun.spawnSync(["bun", "scripts/generate-version.ts"], { stdout: "inherit", stderr: "inherit" }).success) throw new Error("generate-version failed");
  const build = Bun.spawnSync(["bun", "build", "--compile", "src/cli.ts", "--outfile", bin], { stdout: "inherit", stderr: "inherit" });
  if (!build.success) throw new Error("build failed");
}
const ws = join(root, "ws");
mkdirSync(join(ws, "repo"), { recursive: true });
writeFileSync(join(ws, "AGENTS.md"), "Smoke test.\n");
writeFileSync(join(ws, "kmalu.toml"), `name = "smoke"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n\n[projects.demo]\nfolder = "${join(ws, "repo")}"\nworktrees = "${join(ws, "wt")}/{id}"\n`);

function run(...args: string[]) {
  const r = Bun.spawnSync([bin!, ...args], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  if (!r.success) throw new Error(`kmalu ${args.join(" ")} failed:\n${out}`);
  return out;
}

try {
  console.log(run("--version").trim());
  run("check", ws);
  const daemon = Bun.spawn([bin, "daemon", ws], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  let status = "";
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(250);
    try { status = run("status", ws, "--json"); if (status.includes('"agents"') && !status.includes("not running")) break; } catch { /* not up yet */ }
  }
  if (!status.includes('"agents"')) throw new Error("daemon did not answer status");
  run("stop", ws);
  const code = await Promise.race([daemon.exited, Bun.sleep(10000).then(() => "timeout")]);
  if (code === "timeout") { daemon.kill(); throw new Error("daemon did not stop"); }
  console.log("smoke: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
