import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { z } from "zod";
import defaultsPath from "../../defaults/models.toml" with { type: "file" };
import { CHAIN_NAMES, ModelsSchema, WorkspaceSchema, type Models, type Workspace } from "./schema";

export const DEFAULTS_PATH = defaultsPath;

export interface Config {
  /** Workspace folder (absolute). */
  dir: string;
  workspace: Workspace;
  /** defaults/models.toml with the workspace's [models] merged in. */
  models: Models;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid config:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/** "~/x" → "$HOME/x"; relative paths resolve against `base`. */
export function expandPath(p: string, base: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return isAbsolute(p) ? p : resolve(base, p);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** Objects merge key by key; arrays and scalars in `over` replace those in `base`. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

function issues(prefix: string, err: z.ZodError): string[] {
  return err.issues.map((i) => {
    const path = [prefix, ...i.path.map(String)].filter(Boolean).join(".");
    return `${path || "(top)"}: ${i.message}`;
  });
}

async function readToml(path: string, label: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new ConfigError([`${label}: file not found (${path})`]);
  try {
    return Bun.TOML.parse(await file.text());
  } catch (e) {
    throw new ConfigError([`${label}: TOML syntax error: ${(e as Error).message}`]);
  }
}

/** Parse and check a workspace + models pair already in memory. Used by loadConfig and by tests. */
export function parseConfig(dir: string, workspaceRaw: unknown, defaultsRaw: unknown, label = "kmalu.toml"): Config {
  const ws = WorkspaceSchema.safeParse(workspaceRaw);
  if (!ws.success) throw new ConfigError(issues("", ws.error).map((p) => `${label}: ${p}`));
  const merged = deepMerge(defaultsRaw, ws.data.models);
  const models = ModelsSchema.safeParse(merged);
  if (!models.success) throw new ConfigError(issues("models", models.error).map((p) => `${label} + defaults: ${p}`));
  const config: Config = { dir: resolve(dir), workspace: ws.data, models: models.data };
  const problems = crossCheck(config).map((p) => `${label}: ${p}`);
  if (problems.length) throw new ConfigError(problems);
  return config;
}

/** References between parts of the config: model keys, limits, project names. */
function crossCheck({ workspace, models }: Config): string[] {
  const out: string[] = [];
  const known = (key: string) => key in models.roster;
  for (const chain of CHAIN_NAMES) {
    models.chains[chain].forEach((item, i) => {
      const key = item.split(":")[0]!;
      if (!known(key)) out.push(`models.chains.${chain}.${i}: unknown model "${key}"`);
    });
  }
  for (const [key, entry] of Object.entries(models.roster)) {
    if (!entry.limit) continue;
    const [table, name] = entry.limit.split(".") as [string, string];
    const value = table === "opencode_go" ? models.opencode_go[name] : undefined;
    if (value === undefined) out.push(`models.roster.${key}.limit: "${entry.limit}" is not set`);
  }
  if (models.covered_escalation) {
    const c = models.covered_escalation;
    for (const key of [...c.from, c.to.split(":")[0]!]) if (!known(key)) out.push(`models.covered_escalation: unknown model "${key}"`);
  }
  for (const [project, p] of Object.entries(workspace.projects)) {
    p.deny_models.forEach((key, i) => {
      if (!known(key)) out.push(`projects.${project}.deny_models.${i}: unknown model "${key}"`);
    });
  }
  for (const project of Object.keys(workspace.open_weights?.projects ?? {})) {
    if (!(project in workspace.projects)) out.push(`open_weights.projects.${project}: unknown project`);
  }
  workspace.intake.forEach((b, i) => {
    if (b.project !== undefined && !(b.project in workspace.projects)) out.push(`intake.${i}.project: unknown project "${b.project}"`);
  });
  const names = new Set<string>();
  workspace.tools.forEach((t, i) => {
    if (names.has(t.name)) out.push(`tools.${i}.name: "${t.name}" is used twice`);
    names.add(t.name);
  });
  return out;
}

/** Load `<dir>/kmalu.toml` and the default roster, merge, validate. Throws ConfigError. */
export async function loadConfig(dir: string, opts: { defaultsPath?: string } = {}): Promise<Config> {
  const abs = resolve(dir);
  const defaultsPath = opts.defaultsPath ?? DEFAULTS_PATH;
  const [wsRaw, defRaw] = await Promise.all([
    readToml(join(abs, "kmalu.toml"), "kmalu.toml"),
    readToml(defaultsPath, "defaults/models.toml"),
  ]);
  return parseConfig(abs, wsRaw, defRaw);
}
