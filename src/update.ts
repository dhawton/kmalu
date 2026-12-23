import { chmodSync, linkSync, mkdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { COMPILED } from "./self";

const RELEASE_REPO = "dhawton/kmalu";
const RELEASE_ASSETS: Readonly<Record<string, string>> = {
  "darwin-arm64": "kmalu-darwin-arm64",
  "linux-x64": "kmalu-linux-x64",
};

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

export function updateMain(args: string[], out: (message: string) => void, err: (message: string) => void): number {
  if (args.length) {
    err("usage: kmalu update");
    return 2;
  }
  if (!COMPILED) {
    err("kmalu update: requires a standalone binary and cannot run from source");
    return 1;
  }

  try {
    const target = `${process.platform}-${process.arch}`;
    const asset = RELEASE_ASSETS[target];
    if (!asset) throw new Error(`no release asset for ${target}`);
    installLatest(realpathSync(process.execPath), asset);
    out("restart the daemon: kmalu stop <dir> && kmalu start <dir>");
    return 0;
  } catch (error) {
    err(`kmalu update: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
