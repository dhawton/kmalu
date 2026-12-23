import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import type { Config } from "./load";

/** Resolve the prompt directory or a role's file. Missing entries are allowed. */
export function resolvePromptPath({ dir, workspace }: Config, role?: "worker" | "reviewer"): string | undefined {
  const configured = workspace.prompts_dir;
  const portableParts = configured.split(/[\\/]/);
  if (isAbsolute(configured) || win32.isAbsolute(configured) || portableParts.includes("..") || configured.includes("\0")) {
    throw new Error("expected a relative workspace path without parent traversal");
  }

  const root = realpathSync(dir);
  const parts = (sep === "\\" ? portableParts : configured.split(sep)).filter((part) => part && part !== ".");
  if (role) parts.push(`${role}.md`);
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    let info;
    try {
      info = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }

    if (info.isSymbolicLink()) {
      path = realpathSync(path);
      const location = relative(root, path);
      if (location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location)) {
        throw new Error("symbolic link points outside the workspace");
      }
      info = lstatSync(path);
    }

    if (role && index === parts.length - 1) {
      if (!info.isFile()) throw new Error("expected a regular prompt file");
    } else if (!info.isDirectory()) {
      throw new Error("expected a directory");
    }
  }
  return path;
}
