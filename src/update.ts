import { chmodSync, linkSync, mkdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { COMPILED } from "./self";
import { compareRelease, fetchRelease, RELEASE_REPO, releaseAsset, target } from "./upgrade-check";
import { getVersion } from "./version";

function run(args: string[], operation: string): void {
  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (!result.success) {
    const detail = result.stderr.toString().trim() || result.signalCode || `exit code ${result.exitCode}`;
    throw new Error(`${operation} failed (${detail})`);
  }
}

function installLatest(installed: string, asset: string): void {
  // The directory also serializes updates to this path and holds the old binary for recovery.
  const staging = join(dirname(installed), `.${basename(installed)}.update`);
  mkdirSync(staging, { mode: 0o700 });
  const candidate = join(staging, asset);
  const backup = join(staging, "previous");
  let keepBackup = false;
  try {
    run(["gh", "release", "download", "--repo", RELEASE_REPO, "--pattern", asset, "--output", candidate], "release download");
    chmodSync(candidate, 0o755);
    run([candidate, "--version"], "candidate --version");

    linkSync(installed, backup);
    unlinkSync(installed);
    try {
      // Publish the validated inode at the vacant path without clobbering another file.
      linkSync(candidate, installed);
    } catch (installError) {
      try {
        linkSync(backup, installed);
      } catch (restoreError) {
        keepBackup = true;
        throw new Error(`installation failed (${installError}) and restoration failed (${restoreError}). Previous binary saved at ${backup}`);
      }
      throw new Error(`installation failed (${installError}). Previous binary restored`);
    }
  } finally {
    if (!keepBackup) rmSync(staging, { recursive: true, force: true });
  }
}

export async function updateMain(cmd: "upgrade" | "update", args: string[], out: (message: string) => void, err: (message: string) => void): Promise<number> {
  const check = args.length === 1 && args[0] === "--check";
  if (args.length && !check) {
    err(`usage: kmalu ${cmd} [--check]`);
    return 2;
  }
  if (!COMPILED) {
    err(`kmalu ${cmd}: requires a standalone binary and cannot run from source`);
    return 1;
  }

  try {
    if (!releaseAsset) throw new Error(`no release asset for ${target}`);
    if (check) {
      const current = getVersion().version;
      if (current === "dev") throw new Error("this standalone build has no release version to compare");
      const { latest, supported, available } = compareRelease(current, releaseAsset, await fetchRelease());
      const status = !supported ? `No release asset for ${target}` : available ? "Update available" : "No update available";
      out(`${status} (running ${current}, latest ${latest})`);
      return 0;
    }
    installLatest(realpathSync(process.execPath), releaseAsset);
    out("restart the daemon: kmalu restart <dir>");
    return 0;
  } catch (error) {
    const missingGh = check && error instanceof Error && "code" in error && error.code === "ENOENT";
    const detail = missingGh ? "GitHub CLI (gh) was not found on PATH" : error instanceof Error ? error.message : String(error);
    err(`kmalu ${cmd}: ${detail}`);
    return 1;
  }
}
