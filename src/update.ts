import { chmodSync, createReadStream, linkSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { holdLock } from "./bus/lock";
import { automaticExec, COMPILED, installedExec, previousExec } from "./self";
import { calver, compareRelease, fetchRelease, newerThan, RELEASE_REPO, releaseAsset, target, UpdateError, type Release } from "./upgrade-check";
import { getVersion } from "./version";

export class InstallationBusy extends UpdateError {}

export async function probe(path: string, operation: string, signal?: AbortSignal) {
  const proc = Bun.spawn([path, "--version"], {
    cwd: "/", stdin: "ignore", stdout: "pipe", stderr: "ignore", signal, timeout: 10_000, killSignal: "SIGKILL",
  });
  const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  if (code !== 0 || proc.signalCode) throw new UpdateError(`${operation} --version failed`);
  const line = output.trim();
  const match = /^kmalu (\S+) \(build (\S+), [\w.-]+\)$/.exec(line);
  if (!match) throw new UpdateError(`${operation} returned an invalid version`);
  return { line, version: match[1]!, build: match[2]! };
}

async function verify(path: string, release: Release, signal?: AbortSignal) {
  const { size, digest, asset } = release;
  if (size !== undefined && size !== statSync(path).size) throw new UpdateError("release asset size mismatch");
  // Automatic updates require GitHub's SHA-256. Older assets without a digest remain installable by hand.
  if ((signal || digest != null) && (typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/i.test(digest)))
    throw new UpdateError("missing or unsupported release asset digest");
  const hash = new Bun.CryptoHasher("sha256");
  let header: Buffer | undefined;
  for await (const chunk of createReadStream(path, { signal })) {
    header ??= chunk;
    if (!digest) break;
    hash.update(chunk);
  }
  if (typeof digest === "string" && "sha256:" + hash.digest("hex") !== digest.toLowerCase()) throw new UpdateError("release asset SHA-256 mismatch");
  // Reject the wrong executable format even on hosts that can emulate a second architecture.
  const native = header && header.length >= 20 && (
    asset === "kmalu-darwin-arm64" ? header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === 0x0100000c :
    asset === "kmalu-linux-x64" && header.subarray(0, 6).toString("hex") === "7f454c460201" && header.readUInt16LE(18) === 62
  );
  if (!native) throw new UpdateError("release asset platform mismatch");
}

/** Serialize manual and daemon updates across processes. The kernel releases this lock even after a crash. */
export async function withInstallation<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lock = holdLock(join(dirname(path), `.${basename(path)}.update.lock`));
  if (!lock) throw new InstallationBusy("another installation is in progress");
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/** Under withInstallation, check the file on disk again before downloading. A peer may have just updated it. */
export async function install(path: string, release: Release, auto?: { signal: AbortSignal; preflight: (file: string) => Promise<void> }) {
  const signal = auto?.signal;
  const { latest, asset } = release;
  const before = statSync(path, { bigint: true });
  const unchanged = () => {
    const now = statSync(path, { bigint: true });
    if (now.ino !== before.ino || now.dev !== before.dev || now.mtimeNs !== before.mtimeNs)
      throw new UpdateError("installed binary changed during verification");
  };
  const disk = await probe(path, "installed binary", signal);
  if (auto && !/^\d+$/.test(disk.build)) throw new UpdateError("installed binary is a development build");
  if (disk.version === latest) {
    await verify(path, release, signal);
    await auto?.preflight(path);
    unchanged();
    return { changed: false, line: disk.line };
  }
  if (calver.test(disk.version) ? !newerThan(latest, disk.version) : auto || disk.version !== "dev")
    throw new UpdateError("installed version is newer or unknown");
  const staging = mkdtempSync(join(dirname(path), `.${basename(path)}.update-`));
  const candidate = join(staging, asset);
  try {
    const gh = Bun.spawn(["gh", "release", "download", `v${latest}`, "--repo", RELEASE_REPO, "--pattern", asset, "--output", candidate], {
      cwd: "/", env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
      stdin: "ignore", stdout: "ignore", stderr: "ignore", signal, timeout: 120_000, killSignal: "SIGKILL",
    });
    const code = await gh.exited;
    if (code !== 0 || gh.signalCode) throw new UpdateError(`release download failed (${gh.signalCode ?? "gh exit " + code})`);
    await verify(candidate, release, signal);
    chmodSync(candidate, 0o755);
    const result = await probe(candidate, "candidate", signal);
    if (result.version !== latest) throw new UpdateError("candidate version does not match the release tag");
    if (auto && !/^\d+$/.test(result.build)) throw new UpdateError("candidate is a development build");
    await auto?.preflight(candidate);
    signal?.throwIfAborted();
    unchanged();
    // Keep one known runnable inode for service recovery, without opening a gap at the installed path.
    const backup = join(staging, "previous");
    linkSync(path, backup);
    renameSync(backup, previousExec(path));
    // Publish the identity before the executable. Managers require the two paths to
    // name the same inode, so neither a failed rename nor a manual install arms recovery.
    if (auto) {
      const pin = join(staging, "automatic");
      linkSync(candidate, pin);
      renameSync(pin, automaticExec(path));
    }
    // Same filesystem, atomic publication. Failed rename leaves the running file in place.
    renameSync(candidate, path);
    return { changed: true, line: result.line };
  } finally {
    rmSync(staging, { recursive: true, force: true });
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
  const installed = installedExec();
  const fail = (detail: string) => {
    err(`kmalu ${cmd}: FAILED: ${detail}`);
    err(`kmalu ${cmd}: nothing changed. kmalu ${current.version} is still installed.`);
    return 1;
  };
  try {
    out(`kmalu ${cmd}: running ${current.version} (build ${current.build}, ${current.commit}). Checking the latest release...`);
    const release = compareRelease(current.version === "dev" ? "0000.01.0" : current.version, asset, await fetchRelease());
    const { latest } = release;
    if (!release.supported) return fail(`release ${latest} has no ${asset} file`);
    if (current.version !== "dev" && !release.available) {
      out(`kmalu ${cmd}: already up to date (running ${current.version}, latest release ${latest}). Nothing to do.`);
      return 0;
    }
    out(`kmalu ${cmd}: downloading ${latest} (${asset})...`);
    const { changed, line: version } = await withInstallation(installed, () => install(installed, release));
    if (!changed) {
      out(`kmalu ${cmd}: ${latest} already installed by another process. Nothing to do.`);
      return 0;
    }
    out(`kmalu ${cmd}: OK. Updated ${current.version} -> ${latest}. ${installed} now reports: ${version}`);
    out("Running daemons still use the old version. Restart each one when its agents are idle: kmalu restart <dir>");
    return 0;
  } catch (error) {
    return fail(reason(error));
  }
}
