import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CHAIN_NAMES, ConfigError, expandPath, loadConfig, type Config } from "./config";
import { resolvePromptPath } from "./config/prompt-path";
import { describe, resolveChain, type RouterState } from "./router";
import { ROLE_TOOLS } from "./tools/builtin";
import { isLoopback } from "./web/ip";
import { tlsNotes } from "./web/renew";
import { listenPlan, lowPortHint, webNames, type PortEnv } from "./web/listen";

export interface CheckResult {
  ok: boolean;
  /** Problems (each makes the check fail). */
  problems: string[];
  /** What each chain resolves to, per project. */
  report: string[];
  /** Hints that do not fail the check (e.g. the web page cannot open its port on this machine). */
  notes: string[];
}

const SCRIPT = /\.(ts|tsx|js|mjs|sh|py|rb)$/;

/** `kmalu check`: schema, paths exist, tools exist, models known, chains non-empty after filters. */
export async function check(dir: string, opts: { defaultsPath?: string; state?: RouterState; portEnv?: PortEnv } = {}): Promise<CheckResult> {
  let config: Config;
  try {
    config = await loadConfig(dir, opts);
  } catch (e) {
    if (e instanceof ConfigError) return { ok: false, problems: e.problems, report: [], notes: [] };
    throw e;
  }
  const problems = [...checkPaths(config), ...checkTools(config)];
  const report: string[] = [`orchestrator access: ${config.workspace.orchestrator.access}`];
  const state = opts.state ?? { requests: {} };
  const projects: (string | undefined)[] = [undefined, ...Object.keys(config.workspace.projects)];
  const width = Math.max(12, ...projects.map((p) => (p ?? "").length + 2));

  for (const chain of CHAIN_NAMES) {
    report.push(`${chain}`);
    for (const project of projects) {
      const { candidates, skipped } = resolveChain(config, chain, state, project);
      const label = (project ?? "(default)").padEnd(width);
      const line = candidates.length ? candidates.map(describe).join(" → ") : "(empty)";
      const drop = skipped.length ? `   [dropped: ${skipped.map((s) => `${s.key} (${s.why})`).join(", ")}]` : "";
      report.push(`  ${label}${line}${drop}`);
      if (!candidates.length) problems.push(`chain "${chain}" is empty for ${project ? `project ${project}` : "the profile"}`);
    }
  }
  const plan = listenPlan(config.workspace.web.listen);
  const hint = plan ? lowPortHint(plan.ports[0]!, opts.portEnv) : null;
  const notes = hint ? [hint] : [];
  if (plan && !isLoopback(plan.host)) {
    const web = config.workspace.web;
    notes.push(`web: allowed clients: loopback, ${web.allow!.join(", ")}`);
    try {
      notes.push(...tlsNotes(join(config.dir, ".kmalu"), web, webNames(plan.host, web.acme?.names).sans));
    } catch (e) {
      notes.push(`web: ${(e as Error).message}`);
    }
    if ((opts.portEnv?.platform ?? process.platform) === "linux") {
      notes.push(`web: a firewall like ufw may need to allow TCP port ${plan.ports[0] || "shown by kmalu status"} from these clients.`);
    }
  }
  const phone = config.workspace.phone;
  if (phone.enabled) {
    notes.push(`phone: rp_id ${phone.rp_id}, app origins: ${phone.app_origins.join(", ")}, device keys last ${phone.device_days} days`);
    notes.push(`phone: ${pairedCount(join(config.dir, ".kmalu", "devices.json"))}`);
  }
  return { ok: problems.length === 0, problems, report, notes };
}

/** Reads devices.json without making it (check never writes). */
function pairedCount(file: string): string {
  if (!existsSync(file)) return "no phone paired yet (kmalu pair)";
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { passkeys?: unknown[]; devices?: unknown[] };
    const mode = statSync(file).mode & 0o777;
    const perm = mode & 0o077 ? ` (mode ${mode.toString(8)}: should be 600)` : "";
    return `${raw.passkeys?.length ?? 0} passkeys, ${raw.devices?.length ?? 0} device keys in ${file}${perm}`;
  } catch (e) {
    return `cannot read ${file}: ${(e as Error).message}`;
  }
}

function isDir(p: string) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A work tree or linked worktree (`.git`), or a bare repo (HEAD, objects and refs in the folder itself). */
function isGitRoot(p: string) {
  return existsSync(join(p, ".git")) || ["HEAD", "objects", "refs"].every((f) => existsSync(join(p, f)));
}

export function checkPaths(config: Config): string[] {
  const { dir, workspace } = config;
  const out: string[] = [];
  if (workspace.phone.enabled) {
    const plan = listenPlan(workspace.web.listen);
    if (!plan || isLoopback(plan.host)) out.push("phone: pairing needs a LAN listener in [web] listen (with allow)");
  }
  const prompt = expandPath(workspace.prompt, dir);
  if (!existsSync(prompt)) out.push(`prompt: file not found (${prompt})`);
  else {
    try {
      accessSync(prompt, constants.R_OK);
      if (!statSync(prompt).isFile()) out.push("prompt: expected a regular file");
    } catch {
      out.push("prompt: cannot read the prompt file");
    }
  }
  try {
    resolvePromptPath(config);
  } catch (error) {
    out.push(`prompts_dir: ${(error as Error).message}`);
  }
  for (const [name, p] of Object.entries(workspace.projects)) {
    const folder = expandPath(p.folder, dir);
    if (!existsSync(folder)) out.push(`projects.${name}.folder: folder not found (${folder})`);
    else if (!isDir(folder)) out.push(`projects.${name}.folder: ${p.umbrella ? "umbrella root is not a directory" : "folder not found"} (${folder})`);
    else if (p.umbrella && isGitRoot(folder)) out.push(`projects.${name}.folder: umbrella root is a Git repo; point it at the folder that holds the repos (${folder})`);
  }
  return out;
}

export function checkTools({ dir, workspace }: Config): string[] {
  const out: string[] = [];
  // Compile with the same validator as scriptTool, isolated from the running agents' schemas.
  const validator = workspace.tools.length ? new AjvJsonSchemaValidator() : undefined;
  workspace.tools.forEach((t, i) => {
    const at = `tools.${i} (${t.name})`;
    if (ROLE_TOOLS[t.role].includes(t.name)) out.push(`${at}.name: clashes with a built-in tool`);
    const [cmd, ...args] = t.command as [string, ...string[]];
    const local = expandPath(cmd, dir);
    if (!Bun.which(cmd) && !(cmd.includes("/") && existsSync(local))) out.push(`${at}.command: "${cmd}" not found`);
    for (const a of args) {
      if (a.startsWith("-") || !SCRIPT.test(a)) continue;
      const p = expandPath(a, dir);
      if (!existsSync(p)) out.push(`${at}.command: script not found (${p})`);
    }
    const input = expandPath(t.input, dir);
    if (!existsSync(input)) {
      out.push(`${at}.input: file not found (${input})`);
      return;
    }
    let schema;
    try {
      if (!statSync(input).isFile()) throw new Error("expected a regular file");
      schema = JSON.parse(readFileSync(input, "utf8"));
    } catch (e) {
      out.push(`${at}.input: not valid JSON (${(e as Error).message})`);
      return;
    }
    try {
      if (schema?.type !== "object") out.push(`${at}.input: the schema's "type" must be "object"`);
      else validator!.getValidator(schema);
    } catch (e) {
      out.push(`${at}.input: invalid tool schema (${(e as Error).message})`);
    }
  });
  return out;
}
