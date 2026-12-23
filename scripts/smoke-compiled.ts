// Builds the standalone binary and checks it can start a daemon, report status and stop.
// No model is called: the orchestrator only starts a backend when it gets input.
// Usage: bun scripts/smoke-compiled.ts [path-to-binary]   (builds one into a temp folder when no path is given)
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "kmalu-smoke-"));
let bin = Bun.argv[2] ? resolve(Bun.argv[2]) : undefined;
const ws = join(root, "ws");
mkdirSync(join(ws, "repo"), { recursive: true });
writeFileSync(join(ws, "AGENTS.md"), "Smoke test.\n");
writeFileSync(join(ws, "kmalu.toml"), `name = "smoke"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n\n[projects.demo]\nfolder = "${join(ws, "repo")}"\nworktrees = "${join(ws, "wt")}/{id}"\n`);

function build(bin: string) {
  if (!Bun.spawnSync(["bun", "build", "--compile", "src/cli.ts", "--outfile", bin], { stdout: "inherit", stderr: "inherit" }).success) throw new Error("build failed");
}

function run(bin: string, ...args: string[]) {
  const r = Bun.spawnSync([bin, ...args], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  if (!r.success) throw new Error(`kmalu ${args.join(" ")} failed:\n${out}`);
  return out;
}

try {
  if (!bin) {
    // Test the fallback when starting from a clean checkout without generated metadata.
    if (!(await Bun.file("src/version.generated.ts").exists())) {
      const devBin = join(root, "kmalu-dev");
      build(devBin);
      for (const arg of ["--version", "version"]) {
        const version = run(devBin, arg).trim();
        if (version !== "kmalu dev (build local, unknown)") throw new Error(`unexpected development version: ${version}`);
      }
    }
    bin = join(root, "kmalu");
    if (!Bun.spawnSync(["bun", "scripts/generate-version.ts"], { stdout: "inherit", stderr: "inherit" }).success) throw new Error("generate-version failed");
    build(bin);
  }
  console.log(run(bin, "--version").trim());
  run(bin, "check", ws);
  const daemon = Bun.spawn([bin, "daemon", ws], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  let status = "";
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(250);
    try { status = run(bin, "status", ws, "--json"); if (status.includes('"agents"') && !status.includes("not running")) break; } catch { /* not up yet */ }
  }
  if (!status.includes('"agents"')) throw new Error("daemon did not answer status");
  run(bin, "stop", ws);
  const code = await Promise.race([daemon.exited, Bun.sleep(10000).then(() => "timeout")]);
  if (code === "timeout") { daemon.kill(); throw new Error("daemon did not stop"); }
  console.log("smoke: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
