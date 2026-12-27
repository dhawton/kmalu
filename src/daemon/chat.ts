import { isDeepStrictEqual } from "node:util";
import { checkProjectPaths, checkTools } from "../check";
import { CHAIN_NAMES, loadConfig, type Config, type Route, type Workspace } from "../config";
import { projectRepos } from "../intake";
import { resolveChain } from "../router";
import type { Exec } from "./host";

/** Report setting names only. Neither TOML errors nor setting values belong in chat. */
function differences(active: unknown, disk: unknown, path = ""): string[] {
  if (isDeepStrictEqual(active, disk)) return [];
  const table = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (!table(active) || !table(disk)) return [path];
  return [...new Set([...Object.keys(active), ...Object.keys(disk)])].flatMap((key) =>
    differences(active[key], disk[key], path ? `${path}.${key}` : key));
}

/** Apply the same static candidate filters as kmalu check, ignoring temporary cooldowns. */
function emptyChain(config: Config, project?: string, route?: Route) {
  return CHAIN_NAMES.some((chain) => !resolveChain(config, chain, { route }, project).candidates.length);
}

export async function readChatConfig(dir: string) {
  const disk = await loadConfig(dir);
  if (checkProjectPaths(disk).length || checkTools(disk).length ||
      [undefined, ...Object.keys(disk.workspace.projects)].some((name) => emptyChain(disk, name))) {
    throw new Error("invalid workspace configuration");
  }
  return disk;
}

/** A numeric lgtm is resolved using the live project folder, including the single-project default. */
export function retargetsApproval(approved: Set<string>, current: Workspace["projects"], next: Workspace["projects"]) {
  if (![...approved].some((pr) => /^\d+$/.test(pr))) return false;
  return Object.keys(current).length !== Object.keys(next).length ||
    Object.entries(current).some(([name, p]) => next[name]?.folder !== p.folder || next[name]?.lgtm !== p.lgtm);
}

/**
 * Stage every fallible step before publishing the registry. Task records already hold their own paths and
 * read-only flag. Routing and approvals consult live policy, so keep a project with policy changes intact.
 */
export async function prepareReload(active: Config, exec: Exec, route: (project: string) => Route) {
  const disk = await readChatConfig(active.dir);

  const routing = { ...active, workspace: { ...active.workspace, projects: disk.workspace.projects } };
  const projects = { ...active.workspace.projects };
  const changed: string[] = [];
  for (const [name, next] of Object.entries(disk.workspace.projects)) {
    const old = projects[name];
    if (isDeepStrictEqual(old, next)) continue;
    if (old && (old.lgtm !== next.lgtm || !isDeepStrictEqual(old.deny_models, next.deny_models))) continue;
    if (next.deny_models.some((key) => !Object.hasOwn(active.models.roster, key))) continue;
    if (active.workspace.open_weights?.projects[name] !== disk.workspace.open_weights?.projects[name]) continue;
    if (emptyChain(routing, name, route(name))) continue;
    projects[name] = next;
    changed.push(name);
  }
  const workspace = { ...active.workspace, projects };
  const pending = differences({ ...workspace, models: active.models }, { ...disk.workspace, models: disk.models });
  const result = [
    changed.length ? `Reloaded projects for future tasks: ${changed.join(", ")}.` : "No live project changes.",
    `Active projects: ${Object.keys(projects).join(", ") || "(none)"}.`,
    pending.length ? `On disk only, restart required: ${pending.join(", ")}.` : "Configuration matches disk.",
  ].join(" ");
  const repos = changed.length ? await projectRepos({ ...active, workspace }, exec) : undefined;
  return { projects, repos, result };
}
