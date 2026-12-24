import { chmodSync, linkSync, mkdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { COMPILED } from "./self";
import { compareRelease, fetchRelease, RELEASE_REPO, releaseAsset, target } from "./upgrade-check";
import { getVersion } from "./version";

function run(args: string[], operation: string): string {
  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (!result.success) {
    const detail = result.stderr.toString().trim() || result.signalCode || `exit code ${result.exitCode}`;
    throw new Error(`${operation} failed (${detail})`);
  }
  return result.stdout.toString().trim();
}

/** Download the release `tag`, check it runs, and put it at `installed`. Returns the new binary's `--version` line. */
function install(installed: string, asset: string, tag: string): string {
  // The directory also serializes updates to this path and holds the old binary for recovery.
  const staging = join(dirname(installed), `.${basename(installed)}.update`);
  mkdirSync(staging, { mode: 0o700 });
  const candidate = join(staging, asset);
  const backup = join(staging, "previous");
  let keepBackup = false;
  try {
    run(["gh", "release", "download", tag, "--repo", RELEASE_REPO, "--pattern", asset, "--output", candidate], "release download");
    chmodSync(candidate, 0o755);
    const version = run([candidate, "--version"], "candidate --version");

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
    return version;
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

  const asset = releaseAsset;
  if (!asset) {
    err(`kmalu ${cmd}: no release asset for ${target}`);
    return 1;
  }
  const reason = (error: unknown) =>
    error instanceof Error && "code" in error && error.code === "ENOENT" ? "GitHub CLI (gh) was not found on PATH"
      : error instanceof Error ? error.message : String(error);

  if (check) {
    try {
      const current = getVersion().version;
      if (current === "dev") throw new Error("this standalone build has no release version to compare");
      const { latest, supported, available } = compareRelease(current, asset, await fetchRelease());
      const status = !supported ? `No release asset for ${target}` : available ? "Update available" : "No update available";
      out(`${status} (running ${current}, latest ${latest})`);
      return 0;
    } catch (error) {
      err(`kmalu ${cmd}: ${reason(error)}`);
      return 1;
    }
  }

  const current = getVersion();
  const installed = realpathSync(process.execPath);
  const fail = (detail: string) => {
    err(`kmalu ${cmd}: FAILED: ${detail}`);
    if (!detail.includes("Previous binary saved")) err(`kmalu ${cmd}: nothing changed. kmalu ${current.version} is still installed.`);
    return 1;
  };
  let latest: string;
  try {
    out(`kmalu ${cmd}: running ${current.version} (build ${current.build}, ${current.commit}). Checking the latest release...`);
    const release = await fetchRelease();
    const tag = (release as { tag_name?: unknown })?.tag_name;
    if (current.version === "dev") {
      // A local build has no release version to compare: install the latest release.
      if (typeof tag !== "string") throw new Error("invalid GitHub release response");
      latest = tag.slice(1);
    } else {
      const r = compareRelease(current.version, asset, release);
      if (!r.supported) return fail(`release ${r.latest} has no ${asset} file`);
      if (!r.available) {
        out(`kmalu ${cmd}: already up to date (running ${current.version}, latest release ${r.latest}). Nothing to do.`);
        return 0;
      }
      latest = r.latest;
    }
  } catch (error) {
    return fail(reason(error));
  }
  try {
    out(`kmalu ${cmd}: downloading ${latest} (${asset})...`);
    const version = install(installed, asset, `v${latest}`);
    out(`kmalu ${cmd}: OK. Updated ${current.version} -> ${latest}. ${installed} now reports: ${version}`);
    out("Running daemons still use the old version. Restart each one when its agents are idle: kmalu restart <dir>");
    return 0;
  } catch (error) {
    return fail(reason(error));
  }
}
