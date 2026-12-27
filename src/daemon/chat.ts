import { isDeepStrictEqual } from "node:util";
import { checkPaths, checkTools } from "../check";
import { CHAIN_NAMES, loadConfig, type Config, type Route, type Workspace } from "../config";
import { projectRepos } from "../intake";
import { FileState, resolveChain, statePath, type RouterState } from "../router";
import type { Exec } from "./host";
import type { ProjectRepos } from "./protocol";

/** Report setting names only. Neither TOML errors nor setting values belong in chat. */
function differences(active: unknown, disk: unknown, path = ""): string[] {
  if (isDeepStrictEqual(active, disk)) return [];
  const table = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (!table(active) || !table(disk)) return [path];
  return [...new Set([...Object.keys(active), ...Object.keys(disk)])].flatMap((key) =>
    differences(active[key], disk[key], path ? `${path}.${key}` : key));
}

/** Apply the same static candidate filters as kmalu check, ignoring temporary cooldowns. */
function emptyChain(config: Config, state: Pick<RouterState, "route" | "openrouterSpent">, project?: string) {
  return CHAIN_NAMES.some((chain) => !resolveChain(config, chain, state, project).candidates.length);
}

export async function readChatConfig(dir: string) {
  const disk = await loadConfig(dir);
  const saved = new FileState(statePath(disk.dir)).load();
  if (checkPaths(disk).length || checkTools(disk).length ||
      [undefined, ...Object.keys(disk.workspace.projects)].some((name) => emptyChain(disk, saved, name))) {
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
export async function prepareReload(active: Config, exec: Exec, route: (project: string) => Route, activeRepos: ProjectRepos[]) {
  const disk = await readChatConfig(active.dir);

  const routing = { ...active, workspace: { ...active.workspace, projects: disk.workspace.projects } };
  const staged = { ...active.workspace.projects };
  const changed: string[] = [];
  for (const [name, next] of Object.entries(disk.workspace.projects)) {
    const old = staged[name];
    if (isDeepStrictEqual(old, next)) continue;
    if (old && (old.lgtm !== next.lgtm || !isDeepStrictEqual(old.deny_models, next.deny_models))) continue;
    if (next.deny_models.some((key) => !Object.hasOwn(active.models.roster, key))) continue;
    if (active.workspace.open_weights?.projects[name] !== disk.workspace.open_weights?.projects[name]) continue;
    if (emptyChain(routing, { route: route(name) }, name)) continue;
    staged[name] = next;
    changed.push(name);
  }
  // The first project listing a repo owns its intake. Preserve TOML order, retaining removed projects last.
  const names = new Set([...Object.keys(disk.workspace.projects), ...Object.keys(staged)]);
  const projects = Object.fromEntries([...names].filter((n) => Object.hasOwn(staged, n)).map((n) => [n, staged[n]!]));
  const reordered = !isDeepStrictEqual(Object.keys(staged), Object.keys(projects));
  const workspace = { ...active.workspace, projects };
  const pending = differences({ ...workspace, models: active.models }, { ...disk.workspace, models: disk.models });
  const result = [
    changed.length ? `Reloaded projects for future tasks: ${changed.join(", ")}.` : reordered ? "Reloaded project order." : "No live project changes.",
    `Active projects: ${Object.keys(projects).join(", ") || "(none)"}.`,
    pending.length ? `On disk only, restart required: ${pending.join(", ")}.` : "Configuration matches disk.",
  ].join(" ");
  if (!changed.length && !reordered) return { projects, result };
  // A removed project's folder may already be gone. Retain its last known mappings until restart.
  const registered = Object.fromEntries(Object.entries(projects).filter(([name]) => Object.hasOwn(disk.workspace.projects, name)));
  const repos = await projectRepos({ ...active, workspace: { ...workspace, projects: registered } }, exec, { strict: true });
  repos.push(...activeRepos.filter((p) => !Object.hasOwn(disk.workspace.projects, p.name)));
  return { projects, repos, result };
}
