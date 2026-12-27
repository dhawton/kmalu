import { existsSync, linkSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { COMPILED, installedExec, servicePins } from "../self";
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

/** One loop per enabled daemon. Keep the selected release while busy, without holding the shared lock. */
export function watchDaemonUpdates(d: Daemon, advertised: boolean, healthy: () => Promise<boolean>, log: (s: string) => void) {
  if (!COMPILED) return;
  const running = automaticVersion();
  const asset = releaseAsset;
  if (!running || !asset) return;
  const marker = join(d.dir, "auto-update-pending");
  const enabled = d.config.workspace.daemon.auto_update;
  const hadMarker = existsSync(marker);
  if (!enabled && !hadMarker) return;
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
      const result = await install(path, release, { signal, preflight });
      if (result.changed) log(`installed ${latest} (running ${running})`);
      if (mode === "unsupported") {
        attempted = latest;
        log(`${latest} installed, cannot verify service restart policy. Restart through the service manager when idle`);
        return CHECK_MS;
      }
      if (!d.idleForUpdate()) {
        if (!waiting) log(`${latest} installed, waiting for idle agents (including failed agents), reviews and pending work`);
        waiting = true;
        return IDLE_MS;
      }
      waiting = false;
      if (pins) {
        if ((await probe(pins.active, "service fallback", signal)).line !== formatVersion(getVersion()))
          throw new UpdateError("cannot pin the running service version, keeping this daemon running");
        if (!(await loadConfig(d.config.dir)).workspace.daemon.auto_update) return CHECK_MS;
        if (!d.idleForUpdate()) return IDLE_MS;
        clearGuard();
        rmSync(pins.next, { force: true });
        linkSync(path, pins.next);
      }
      rmSync(marker, { force: true });
      writeFileSync(marker, latest, { mode: 0o600, flag: "wx" });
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

  async function start() {
    try {
      const expected = readFileSync(marker, "utf8");
      if (!calver.test(expected)) {
        log("malformed auto-update-pending marker, discarding it");
        rmSync(marker);
      } else if ((running === expected || newerThan(running!, expected)) && await healthy().catch(() => false)) {
        rmSync(marker);
        log(`confirmed ${running} on the daemon socket`);
      } else {
        attempted = expected;
        log(`could not confirm ${expected} (running ${running}). Automatic restart for this version is suppressed`);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        log("cannot verify pending update, check .kmalu/auto-update-pending");
      }
    }
    if (signal.aborted) return;
    try {
      if (hadMarker) clearGuard();
      if (pins) {
        // Snapshot the process that actually booted, before a peer can replace the shared path.
        if (enabled) {
          rmSync(pins.active, { force: true });
          linkSync(process.execPath, pins.active);
        }
        rmSync(pins.next, { force: true });
      }
    } catch {
      log("cannot prepare safe service recovery, check directory permissions");
      return;
    }
    if (enabled) scheduleChecks(signal, check, log);
  }
  void start();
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
