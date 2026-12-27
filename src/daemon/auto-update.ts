import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { COMPILED, installedExec } from "../self";
import { install, InstallationBusy, UpdateError, withInstallation } from "../update";
import { calver, CHECK_HOURS, compareRelease, fetchRelease, newerThan, releaseAsset, type Release } from "../upgrade-check";
import { getVersion } from "../version";
import type { Daemon } from "./daemon";
import { serviceRestartCommand } from "./launch";

const CHECK_MS = CHECK_HOURS * 3_600_000;
const IDLE_MS = 30_000;

export function automaticVersion(compiled = COMPILED, info = getVersion()) {
  if (compiled && calver.test(info.version) && /^\d+$/.test(info.build)) return info.version;
}

export function restartMode(name: string, advertised: boolean, options: Parameters<typeof serviceRestartCommand>[1] = {}) {
  const command = serviceRestartCommand(name, options);
  if (!command && !advertised) return "detached";
  if (advertised && (command === `systemctl --user restart kmalu.${name}.service` ||
      command?.endsWith(`/kmalu.${name}`))) return "service";
  return "unsupported";
}

/** One loop per enabled daemon. Keep the selected release while busy, without holding the shared lock. */
export function watchDaemonUpdates(d: Daemon, advertised: boolean, healthy: () => Promise<boolean>, log: (s: string) => void) {
  if (!d.config.workspace.daemon.auto_update || !COMPILED) return;
  const running = automaticVersion();
  const asset = releaseAsset;
  if (!running || !asset) return;
  const mode = restartMode(d.config.workspace.name, advertised, d.opts);
  const marker = join(d.dir, "auto-update-pending");
  const { signal } = d.updateController;
  const path = installedExec();
  let selected: Release | undefined;
  let refreshAt = 0;
  let attempted: string | undefined;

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
        log(`${latest} installed, cannot verify service restart policy. Restart through the service manager when idle`);
        return CHECK_MS;
      }
      if (!d.idleForUpdate()) return IDLE_MS;
      if (attempted) rmSync(marker, { force: true });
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
      if (!calver.test(expected)) throw new Error();
      if (running === expected && await healthy()) {
        rmSync(marker);
        log(`confirmed ${expected} on the daemon socket`);
      } else {
        attempted = expected;
        log(`could not confirm ${expected} (running ${running}). Automatic restart for this version is suppressed`);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        log("cannot verify pending update, check .kmalu/auto-update-pending");
        return;
      }
    }
    if (!signal.aborted) scheduleChecks(signal, check, log);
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
      if (e instanceof InstallationBusy && contention++ < 5) delay = 1000 * 2 ** contention;
      else {
        contention = 0;
        if (!signal.aborted) log(`${e instanceof UpdateError ? e.message : "check or install failed, check gh and file permissions"}. Retry in ${CHECK_HOURS}h`);
      }
    }
    if (!signal.aborted) timer = setTimeout(tick, delay);
  }

  void tick();
}
