// Which GitHub repos belong to which project: the `origin` remote of the project folder, or of each child repo of an
// umbrella project.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expandPath, type Config } from "../config";
import type { ProjectRepos } from "../daemon/protocol";
import type { Exec } from "./github";

/**
 * "owner/name" from a git remote URL, or null. Forms: `git@host:owner/name(.git)`, `ssh://git@host[:port]/owner/name`,
 * `https://[user@]host/owner/name(.git)`, `git://host/owner/name`.
 */
export function repoFromRemote(url: string): string | null {
  const u = url.trim();
  let path: string | undefined;
  const scp = /^[^/@\s]+@[^:/\s]+:(.+)$/.exec(u); // git@github.com:owner/name.git
  if (scp) path = scp[1];
  else {
    const m = /^(?:ssh|https?|git|git\+ssh):\/\/[^/]+\/(.+)$/.exec(u);
    if (m) path = m[1];
  }
  if (!path) return null;
  const parts = path.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, name] = parts.slice(-2) as [string, string];
  return `${owner}/${name}`;
}

/** Every project key with its repos, in kmalu.toml order. A folder without an origin remote adds no repo. */
export async function projectRepos(config: Config, exec: Exec, options: {
  strict?: boolean;
  retained?: ReadonlyMap<string, ProjectRepos>;
} = {}): Promise<ProjectRepos[]> {
  const { strict = false, retained } = options;
  const out: ProjectRepos[] = [];
  for (const [name, p] of Object.entries(config.workspace.projects)) {
    const previous = retained?.get(name);
    if (previous) {
      out.push(previous);
      continue;
    }
    const folder = expandPath(p.folder, config.dir);
    const folders = p.umbrella ? childRepos(folder, strict) : [folder];
    const repos: string[] = [];
    for (const f of folders) {
      const r = await originRepo(exec, f, strict);
      if (r && !repos.includes(r)) repos.push(r);
    }
    out.push({ name, repos });
  }
  return out;
}

function childRepos(folder: string, strict: boolean): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && existsSync(join(folder, e.name, ".git")))
      .map((e) => join(folder, e.name))
      .sort();
  } catch (e) {
    if (strict) throw e;
    return [];
  }
}

async function originRepo(exec: Exec, folder: string, strict: boolean): Promise<string | null> {
  if (!strict && !existsSync(folder)) return null;
  try {
    const r = await exec(["git", "remote", "get-url", "origin"], folder);
    if (r.code === 0) return repoFromRemote(r.out);
    // git remote get-url exits 2 for an absent origin. A plain project folder may not be a Git repo yet.
    if (r.code === 2 || (r.code === 128 && !existsSync(join(folder, ".git")) && !existsSync(join(folder, "HEAD")))) return null;
    if (strict) throw new Error("cannot read project remote");
  } catch (e) {
    if (strict) throw e;
  }
  return null;
}

/** The project of a repo ("owner/name", any case): the first project that lists it, else "". */
export function projectOf(projects: ProjectRepos[], repo: string): string {
  const r = repo.toLowerCase();
  return projects.find((p) => p.repos.some((x) => x.toLowerCase() === r))?.name ?? "";
}
