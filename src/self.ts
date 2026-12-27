import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** True when kmalu runs as a `bun build --compile` binary (entry point lives in Bun's virtual /$bunfs). */
export const COMPILED = import.meta.path.startsWith("/$bunfs/") || import.meta.path.startsWith("B:/~BUN/");

/** Path of the CLI entry point when kmalu runs from source. */
export const CLI_PATH = join(import.meta.dir, "cli.ts");

/** Linux reports a replaced or removed executable as "<path> (deleted)". The path itself may hold a new file. */
export function stripDeleted(path: string): string {
  return path.replace(/ \(deleted\)$/, "");
}

function resolveAtStart(path: string): string {
  const plain = stripDeleted(path);
  try {
    return realpathSync(plain);
  } catch {
    return plain;
  }
}

/** The installed executable path, resolved once at start while it surely exists. `kmalu update` may replace its inode later. */
const STARTED_AS = resolveAtStart(process.execPath);

/**
 * The executable to launch now: the file that sits on disk at the installed path, not the inode this process runs.
 * Tries the current `execPath` (minus a "(deleted)" suffix), then the path kept from start. Falls back to the kept path.
 */
export function installedExec(execPath = process.execPath, startedAs = STARTED_AS, exists: (p: string) => boolean = existsSync): string {
  for (const path of [stripDeleted(execPath), startedAs]) if (exists(path)) return path;
  return startedAs;
}

/** The command that runs kmalu itself with `args`, from source or as a compiled binary. */
export function selfCommand(...args: string[]): string[] {
  const exec = installedExec();
  return COMPILED ? [exec, ...args] : [exec, CLI_PATH, ...args];
}

/** One previous executable beside the installation, shared by all workspaces. */
export function previousExec(path: string) {
  return join(dirname(path), `.${basename(path)}.previous`);
}
