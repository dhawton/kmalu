export interface VersionInfo {
  version: string;
  build: string;
  commit: string;
}

function git(...args: string[]): string | undefined {
  try {
    const result = Bun.spawnSync(["git", ...args], { cwd: import.meta.path.startsWith("/$bunfs/") ? process.cwd() : import.meta.dir, stderr: "ignore" });
    if (result.success) return result.stdout.toString().trim() || undefined;
  } catch {
    // Git may be unavailable when running outside a checkout.
  }
}

export function getVersion(): VersionInfo {
  try {
    // A literal require lets Bun include the generated module in the standalone binary.
    return (require("./version.generated") as { versionInfo: VersionInfo }).versionInfo;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "MODULE_NOT_FOUND") {
      throw error;
    }
  }

  return readGitVersion();
}

export function readGitVersion(): VersionInfo {
  return {
    version: git("describe", "--tags", "--abbrev=0", "--match", "v*")?.slice(1) || "dev",
    build: "local",
    commit: git("rev-parse", "--short=7", "HEAD") ?? "unknown",
  };
}

export function formatVersion({ version, build, commit }: VersionInfo): string {
  return `kmalu ${version} (build ${build}, ${commit})`;
}
