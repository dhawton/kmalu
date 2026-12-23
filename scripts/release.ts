const repo = import.meta.dir + "/..";

export function nextVersion(tags: Iterable<string>, now: Date): string {
  const year = String(now.getUTCFullYear()).padStart(4, "0");
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const versionPrefix = `${year}.${month}`;
  const pattern = new RegExp(`^v${year}\\.${month}\\.(0|[1-9][0-9]*)$`);
  let nextMicro = 0n;
  for (const tag of tags) {
    const micro = pattern.exec(tag)?.[1];
    if (micro !== undefined && BigInt(micro) >= nextMicro) nextMicro = BigInt(micro) + 1n;
  }
  return `${versionPrefix}.${nextMicro}`;
}

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe" });
  if (!result.success) {
    throw new Error(result.stderr.toString().trim() || `git ${args[0]} failed`);
  }
  return result.stdout.toString().trim();
}

function release(args: string[]): void {
  if (args.length === 1 && args[0] === "--dry-run") {
    console.log(`v${nextVersion(git("tag", "--list").split("\n"), new Date())}`);
    return;
  }
  if (args.length) throw new Error("usage: bun scripts/release.ts [--dry-run]");

  if (git("branch", "--show-current") !== "main") throw new Error("check out main first");
  if (git("status", "--porcelain", "--untracked-files=all")) throw new Error("the worktree must be clean");
  git("fetch", "--tags", "origin", "main");

  const commit = git("rev-parse", "HEAD");
  if (commit !== git("rev-parse", "FETCH_HEAD")) throw new Error("main must match origin/main");

  const tag = `v${nextVersion(git("tag", "--list").split("\n"), new Date())}`;
  git("tag", "--annotate", tag, "--message", `Release ${tag}`, commit);
  try {
    git("push", "origin", `refs/tags/${tag}`);
  } catch (error) {
    throw new Error(`${tag} was created locally. Check the push result before retrying. ${error}`);
  }
  console.log(tag);
}

if (import.meta.main) {
  try {
    release(process.argv.slice(2));
  } catch (error) {
    console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
