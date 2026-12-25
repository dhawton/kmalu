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
writeFileSync(join(ws, "kmalu.toml"), `name = "smoke"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n\n[projects.demo]\nfolder = "${join(ws, "repo")}"\nworktrees = "${join(ws, "wt")}/{id}"\n\n[web]\nlisten = "127.0.0.1:0"\n`);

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

  // ---- web page: login link, session cookie, /api/info ----
  {
    const web = (JSON.parse(status) as { web?: string }).web;
    if (!web) throw new Error("status has no web URL");
    const link = run(bin, "web", ws, "--no-open").trim().split("\n").at(-1)!;
    if (!link.startsWith(`${web}/login?token=`)) throw new Error(`unexpected login link: ${link}`);
    const login = await fetch(link, { redirect: "manual" });
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    if (login.status !== 303 || !cookie?.startsWith(`kmalu_session_${new URL(web).port}=`)) throw new Error(`login: expected 303 and a cookie, got ${login.status}`);
    const info = await fetch(`${web}/api/info`, { headers: { Cookie: cookie } });
    const body = (await info.json()) as { workspace?: string };
    if (info.status !== 200 || body.workspace !== "smoke") throw new Error(`/api/info: got ${info.status} ${JSON.stringify(body)}`);
    const anon = await fetch(`${web}/api/info`);
    if (anon.status !== 401) throw new Error(`/api/info without a session: expected 401, got ${anon.status}`);
    const page = await fetch(`${web}/`, { headers: { Cookie: cookie } });
    const html = await page.text();
    const script = html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/)?.[1];
    if (page.status !== 200 || !html.includes('id="app"') || !script) throw new Error("expected the built Vue page at /");
    const js = await fetch(web + script, { headers: { Cookie: cookie } });
    if (js.status !== 200 || !js.headers.get("content-type")?.includes("javascript") || !(await js.text()).length) {
      throw new Error(`expected JavaScript at ${script}`);
    }
    console.log(`smoke: web ok (${web})`);
  }

  run(bin, "stop", ws);
  const code = await Promise.race([daemon.exited, Bun.sleep(10000).then(() => "timeout")]);
  if (code === "timeout") { daemon.kill(); throw new Error("daemon did not stop"); }
  console.log("smoke: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
