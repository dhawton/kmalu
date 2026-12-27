import { isDeepStrictEqual } from "node:util";
import { checkProjectPaths } from "../check";
import { loadConfig, type Config } from "../config";
import { projectRepos } from "../intake";
import type { Exec } from "./host";

/** Report setting names only. Neither TOML errors nor setting values belong in chat. */
function differences(active: unknown, disk: unknown, path = ""): string[] {
  if (isDeepStrictEqual(active, disk)) return [];
  const table = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (!table(active) || !table(disk)) return [path];
  return [...new Set([...Object.keys(active), ...Object.keys(disk)])].flatMap((key) =>
    differences(active[key], disk[key], path ? `${path}.${key}` : key));
}

/**
 * Stage every fallible step before publishing the registry. Task records already hold their own paths and
 * read-only flag. Routing and approvals consult live policy, so keep a project with policy changes intact.
 */
export async function prepareReload(active: Config, exec: Exec) {
  const disk = await loadConfig(active.dir);
  if (checkProjectPaths(disk).length) throw new Error("invalid project folders");

  const projects = { ...active.workspace.projects };
  const changed: string[] = [];
  for (const [name, next] of Object.entries(disk.workspace.projects)) {
    const old = projects[name];
    if (isDeepStrictEqual(old, next)) continue;
    if (old && (old.lgtm !== next.lgtm || !isDeepStrictEqual(old.deny_models, next.deny_models))) continue;
    if (next.deny_models.some((key) => !Object.hasOwn(active.models.roster, key))) continue;
    if (active.workspace.open_weights?.projects[name] !== disk.workspace.open_weights?.projects[name]) continue;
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
