import { join } from "node:path";

/** True when kmalu runs as a `bun build --compile` binary (entry point lives in Bun's virtual /$bunfs). */
export const COMPILED = import.meta.path.startsWith("/$bunfs/") || import.meta.path.startsWith("B:/~BUN/");

/** Path of the CLI entry point when kmalu runs from source. */
export const CLI_PATH = join(import.meta.dir, "cli.ts");

/** The command that runs kmalu itself with `args`, from source or as a compiled binary. */
export function selfCommand(...args: string[]): string[] {
  return COMPILED ? [process.execPath, ...args] : [process.execPath, CLI_PATH, ...args];
}
