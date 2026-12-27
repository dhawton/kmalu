import { existsSync, linkSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { COMPILED, installedExec, previousExec, servicePins } from "../self";
import { install, InstallationBusy, probe, withInstallation } from "../update";
import { calver, CHECK_HOURS, compareRelease, fetchRelease, newerThan, releaseAsset, UpdateError, type Release } from "../upgrade-check";
import { formatVersion, getVersion } from "../version";
import type { Daemon } from "./daemon";
import { ownCgroup, REPLACEMENT_WAIT_MS, serviceRestartCommand } from "./launch";

const CHECK_MS = CHECK_HOURS * 3_600_000;
const IDLE_MS = 30_000;

export function automaticVersion(compiled = COMPILED, info = getVersion()) {
  if (compiled && calver.test(info.version) && /^\d+$/.test(info.build)) return info.version;
}

export function restartMode(name: string, advertised: boolean, options: Parameters<typeof serviceRestartCommand>[1] = {}) {
  const command = serviceRestartCommand(name, options);
  if (!command && !advertised) {
    const platform = options.platform ?? process.platform;
    const job = (options.env ?? process.env).XPC_SERVICE_NAME;
    const parts = (options.cgroup ?? ownCgroup(platform)).split(/[\n/]/);
    if (process.pid === 1 || (platform === "darwin" && job && job !== "0") ||
        (platform === "linux" && parts.some(p => p.endsWith(".service") && !/^user@\d+\.service$/.test(p)))) return "unsupported";
    return "detached";
  }
  if (advertised && (command === `systemctl --user restart kmalu.${name}.service` ||
      command?.endsWith(`/kmalu.${name}`))) return "service";
  return "unsupported";
}

const MANAGED = "service ";

/** During the manager's restart delay, the workspace lock is free but the manager owns the next boot. */
export function managedHandoff(dir: string): boolean {
  try {
    const value = readFileSync(join(dir, ".kmalu/auto-update-pending"), "utf8");
    return value.startsWith(MANAGED) && calver.test(value.slice(MANAGED.length));
  } catch {
    return false;
  }
}

/** Publish a new pin only when the link succeeded. A rename of two names for one inode is a no-op. */
export function replacePin(source: string, pin: string) {
  const tmp = pin + "." + crypto.randomUUID();
  linkSync(source, tmp);
  try {
    renameSync(tmp, pin);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Under the installation lock, repair a boot-time snapshot if a peer published between exec and boot. */
export async function ensureFallback(path: string, active: string, running: string, signal: AbortSignal, boot = path) {
  for (const file of new Set([active, boot, path, previousExec(path)])) {
    if (!existsSync(file)) continue;
    const version = await probe(file, "service fallback", signal).catch(() => undefined);
    signal.throwIfAborted();
    if (version?.line !== running) continue;
    if (file !== active) replacePin(file, active);
    return;
  }
  throw new UpdateError("cannot pin the running version, restart the service manually when idle");
}

/** One loop per enabled daemon. Keep the selected release while busy, without holding the shared lock. */
export function watchDaemonUpdates(d: Daemon, advertised: boolean, healthy: () => Promise<boolean>, log: (s: string) => void) {
  if (!COMPILED) return;
  const running = automaticVersion();
  const asset = releaseAsset;
  if (!running || !asset) return;
  const marker = join(d.dir, "auto-update-pending");
  const enabled = d.config.workspace.daemon.auto_update;
  const hadMarker = existsSync(marker);
  const guarded = advertised && existsSync(join(d.dir, "auto-update-starting"));
  if (!enabled && !advertised && !hadMarker) return;
  const mode = restartMode(d.config.workspace.name, advertised, d.opts);
  const { signal } = d.updateController;
  const path = installedExec();
  const pins = mode === "service" ? servicePins(path, d.config.dir) : undefined;
  let selected: Release | undefined;
  let refreshAt = 0;
  let attempted: string | undefined;
  let waiting = false;

  // The pending version suppresses a retry. The guard only bounds startup attempts for one handoff.
  function clearGuard() {
    for (const suffix of ["auto-update-starting/recovery", "auto-update-starting"]) {
      try { rmdirSync(join(d.dir, suffix)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
  }

  if (!enabled) {
    // A previously opted-in service may still have the generated wrapper and pins.
    try {
      if (pins) {
        rmSync(pins.active, { force: true });
        rmSync(pins.next, { force: true });
      }
      if (guarded) clearGuard();
      if (hadMarker) rmSync(marker);
    } catch {
      log("could not clear stale service update state");
    }
    return;
  }

  async function preflight(file: string) {
    // Check the workspace with the replacement's own schema before giving up a healthy daemon.
    const probe = Bun.spawn([file, "check", d.config.dir], {
      cwd: "/", stdin: "ignore", stdout: "ignore", stderr: "ignore", signal, timeout: 15_000, killSignal: "SIGKILL",
    });
    if (await probe.exited !== 0 || probe.signalCode) throw new UpdateError("new binary failed kmalu check, keeping this daemon running");
    if (!(await loadConfig(d.config.dir)).workspace.daemon.auto_update) throw new UpdateError("automatic updates disabled");
  }

  async function check(): Promise<number> {
    if (!selected || Date.now() >= refreshAt) {
      selected = undefined;
      const release = compareRelease(running!, asset!, await fetchRelease(signal));
      if (!release.available || (attempted && !newerThan(release.latest, attempted))) return CHECK_MS;
      selected = release;
      waiting = false;
      refreshAt = Date.now() + CHECK_MS;
    } else if (!d.idleForUpdate()) return IDLE_MS;

    const release = selected;
    const latest = release.latest;
    return withInstallation(path, async () => {
      if (!(await loadConfig(d.config.dir)).workspace.daemon.auto_update) return CHECK_MS;
      signal.throwIfAborted();
      if (pins) await ensureFallback(path, pins.active, formatVersion(getVersion()), signal);
      const result = await install(path, release, { signal, preflight });
      if (result.changed) log(`installed ${latest} (running ${running})`);
      if (mode === "unsupported") {
        attempted = latest;
        log(`${latest} installed, cannot verify service restart policy. Restart manually when idle`);
        return CHECK_MS;
      }
      if (!d.idleForUpdate()) {
        if (!waiting) log(`${latest} installed, waiting for idle agents (including failed agents), reviews and pending work`);
        waiting = true;
        return IDLE_MS;
      }
      waiting = false;
      const { workspace } = await loadConfig(d.config.dir);
      if (!workspace.daemon.auto_update) return CHECK_MS;
      if (!d.idleForUpdate(workspace.projects)) return IDLE_MS;
      if (pins) {
        clearGuard();
        replacePin(path, pins.next);
      }
      rmSync(marker, { force: true });
      writeFileSync(marker, pins ? MANAGED + latest : latest, { mode: 0o600, flag: "wx" });
      try {
        if (d.restartForUpdate(mode === "service")) {
          log(`restarting for ${latest}, awaiting confirmation on startup`);
          return CHECK_MS;
        }
      } catch {
        rmSync(marker, { force: true });
        throw new UpdateError("could not save state or launch replacement, keeping this daemon running");
      }
      rmSync(marker, { force: true });
      return IDLE_MS;
    });
  }

  let prepared = false;
  async function prepare() {
    let confirmed = false;
    if (hadMarker && existsSync(marker)) {
      const pending = readFileSync(marker, "utf8");
      const expected = pending.startsWith(MANAGED) ? pending.slice(MANAGED.length) : pending;
      if (!calver.test(expected)) {
        log("malformed auto-update-pending marker, discarding it");
        rmSync(marker);
      } else if ((running === expected || newerThan(running!, expected)) && await healthy().catch(() => false)) {
        confirmed = true;
      } else {
        attempted = expected;
        log(`could not confirm ${expected} (running ${running}). Automatic restart for this version is suppressed`);
      }
    }
    signal.throwIfAborted();
    if (!attempted) {
      // A healthy start has finished its attempt even if the installation lock
      // is busy. Keep the candidate pin until its replacement has been verified.
      if (guarded) clearGuard();
      if (confirmed) rmSync(marker);
      // A peer may have published between exec and boot. Verify the fallback before
      // retiring the old one, even when GitHub is unreachable or no release is newer.
      if (pins) await withInstallation(path, () =>
        ensureFallback(path, pins.active, formatVersion(getVersion()), signal, process.execPath));
      signal.throwIfAborted();
    }
    if (pins) rmSync(pins.next, { force: true });
    if (confirmed) log(`confirmed ${running} on the daemon socket`);
    prepared = true;
  }
  scheduleChecks(signal, async () => {
    if (!prepared) await prepare();
    return check();
  }, log);
}

/** Schedule after completion, with bounded retries only when a peer holds the lock. */
export function scheduleChecks(signal: AbortSignal, check: () => Promise<number>, log: (message: string) => void) {
  let contention = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  async function tick() {
    let delay = CHECK_MS;
    try {
      delay = await check();
      contention = 0;
    } catch (e) {
      if (e instanceof InstallationBusy && contention++ < 10) delay = Math.min(IDLE_MS, 1000 * 2 ** contention);
      else {
        contention = 0;
        if (!signal.aborted) log(`${e instanceof UpdateError ? e.message : "check or install failed, check gh and file permissions"}. Retry in ${CHECK_HOURS}h`);
      }
    }
    if (!signal.aborted) timer = setTimeout(tick, delay);
  }

  void tick();
}

/** The old process stays available until its detached replacement confirms or dies. Never kill a slow daemon. */
export async function needsRecovery(child: Pick<Bun.Subprocess, "exitCode" | "signalCode">, dir: string,
  serving: () => Promise<boolean>, log: (message: string) => void, timeout = REPLACEMENT_WAIT_MS + 15_000) {
  const deadline = Date.now() + timeout;
  while (existsSync(join(dir, "auto-update-pending"))) {
    if (child.exitCode !== null || child.signalCode) {
      if (await serving()) return false;
      log("replacement exited before confirmation, resuming with the previous daemon");
      return true;
    }
    if (Date.now() >= deadline) {
      if (await serving()) {
        log("replacement is serving but did not confirm its version, check the daemon log");
        return false;
      }
      log("replacement did not answer, attempting recovery under the workspace lock");
      return true;
    }
    await Bun.sleep(200);
  }
  return false;
}
