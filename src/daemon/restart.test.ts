// Restart pieces that need no socket: the installed executable path, the replacement command, the lock wait, the CLI.
import { afterEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedExec, previousExec, stripDeleted } from "../self";
import { InstallationBusy } from "../update";
import { automaticVersion, ensureFallback, needsRecovery, replacePin, restartMode, scheduleChecks } from "./auto-update";
import { daemonCommand, serviceRestartCommand } from "./launch";
import { restartMain, startWhenFree } from "./command";
import { DaemonLockedError } from "./daemon";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "kmalu-restart-"));
  dirs.push(d);
  return d;
};

describe("the installed executable path", () => {
  test("strips the suffix Linux adds when update replaced the running inode", () => {
    expect(stripDeleted("/opt/bin/kmalu (deleted)")).toBe("/opt/bin/kmalu");
    expect(stripDeleted("/opt/bin/kmalu")).toBe("/opt/bin/kmalu");
  });

  test("launches the file on disk at the installed path, not the replaced inode", () => {
    const onDisk = new Set(["/opt/bin/kmalu"]);
    const exists = (p: string) => onDisk.has(p);
    expect(installedExec("/opt/bin/kmalu (deleted)", "/opt/bin/kmalu", exists)).toBe("/opt/bin/kmalu");
    expect(installedExec("/opt/bin/kmalu", "/opt/bin/kmalu", exists)).toBe("/opt/bin/kmalu");
  });

  test("keeps the path from start when the current one is gone, and when nothing exists", () => {
    expect(installedExec("/tmp/moved/kmalu", "/opt/bin/kmalu", (p) => p === "/opt/bin/kmalu")).toBe("/opt/bin/kmalu");
    expect(installedExec("/tmp/moved/kmalu", "/opt/bin/kmalu", () => false)).toBe("/opt/bin/kmalu");
  });

  test("the replacement daemon command uses that path and waits for the lock", () => {
    const cmd = daemonCommand("/ws", true);
    expect(cmd[0]).toBe(installedExec());
    expect(cmd.slice(-3)).toEqual(["daemon", "/ws", "--wait-for-lock"]);
    expect(daemonCommand("/ws").includes("--wait-for-lock")).toBe(false);
  });
});

describe("a daemon run by kmalu service", () => {
  test("is told to restart through its service manager", () => {
    const cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/kmalu.ws.service\n";
    expect(serviceRestartCommand("ws", { platform: "linux", cgroup })).toBe("systemctl --user restart kmalu.ws.service");
    // A system unit gets no --user, and a unit saved under another kmalu name is named in the command.
    expect(serviceRestartCommand("ws", { platform: "linux", cgroup: "0::/system.slice/kmalu.ws.service\n" })).toBe("systemctl restart kmalu.ws.service");
    expect(serviceRestartCommand("ws", { platform: "linux", cgroup: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/kmalu.service\n" })).toBe("systemctl --user restart kmalu.service");
    expect(serviceRestartCommand("ws", { platform: "darwin", env: { XPC_SERVICE_NAME: "kmalu.ws" }, uid: 501 })).toBe("launchctl kickstart -k gui/501/kmalu.ws");
  });

  test("only this workspace's own unit or job counts: an inherited INVOCATION_ID is no evidence", () => {
    const env = { INVOCATION_ID: "abc", XPC_SERVICE_NAME: "0" };
    expect(serviceRestartCommand("ws", { platform: "linux", env, cgroup: "0::/system.slice/runner.service\n" })).toBeNull();
    expect(serviceRestartCommand("ws", { platform: "linux", env, cgroup: "" })).toBeNull();
    expect(serviceRestartCommand("ws", { platform: "darwin", env })).toBeNull();
  });

  test("any kmalu unit refuses and is named; other units and other launchd jobs do not", () => {
    expect(serviceRestartCommand("ws", { platform: "linux", cgroup: "0::/app.slice/kmalu.other.service\n" })).toBe("systemctl restart kmalu.other.service");
    expect(serviceRestartCommand("ws", { platform: "linux", cgroup: "0::/app.slice/not-kmalu.service\n" })).toBeNull();
    expect(serviceRestartCommand("ws", { platform: "darwin", env: { XPC_SERVICE_NAME: "kmalu.other" } })).toBeNull();
  });
});

describe("the replacement waits for the old daemon", () => {
  const locked = (times: number) => {
    let n = 0;
    return {
      get tries() {
        return n;
      },
      async start() {
        if (++n <= times) throw new DaemonLockedError("held");
      },
    };
  };

  test("retries while the lock is held and starts once it is free", async () => {
    const d = locked(3);
    await startWhenFree(d, "/ws", 2000, 5);
    expect(d.tries).toBe(4);
  });

  test("gives up after the wait with an actionable message", async () => {
    const d = locked(1_000_000);
    const err = await startWhenFree(d, "/ws", 60, 5).catch((e) => e);
    expect(err).toBeInstanceOf(DaemonLockedError);
    expect(err.message).toContain("still holds the workspace lock");
    expect(err.message).toContain("kmalu stop /ws");
  });

  test("without a wait the first lock error passes through", async () => {
    const err = await startWhenFree(locked(5), "/ws", 0, 5).catch((e) => e);
    expect(err.message).toBe("held");
  });

  test("other errors are not retried", async () => {
    let n = 0;
    const err = await startWhenFree({ start: async () => {
      n++;
      throw new Error("boom");
    } }, "/ws", 1000, 5).catch((e) => e);
    expect(err.message).toBe("boom");
    expect(n).toBe(1);
  });
});

describe("kmalu restart", () => {
  test("says how to start a daemon when none runs", async () => {
    const dir = tmp();
    const err: string[] = [];
    expect(await restartMain([dir], () => {}, (s) => err.push(s))).toBe(1);
    expect(err.join("\n")).toContain(`no daemon runs for ${dir}`);
    expect(err.join("\n")).toContain(`kmalu start ${dir}`);
  });
});

test("automatic updates run only on compiled release builds", () => {
  const info = { version: "2026.01.10", build: "8", commit: "abc1234" };
  expect(automaticVersion(true, info)).toBe(info.version);
  expect(automaticVersion(false, info)).toBeUndefined();
  expect(automaticVersion(true, { ...info, build: "local" })).toBeUndefined();
  expect(automaticVersion(true, { ...info, version: "dev" })).toBeUndefined();
});

test("only matching generated services may exit to let the manager restart them", () => {
  const linux = { platform: "linux", cgroup: "0::/user.slice/user@1000.service/app.slice/kmalu.ws.service" };
  const mac = { platform: "darwin", env: { XPC_SERVICE_NAME: "kmalu.ws" }, uid: 501 };
  for (const opts of [linux, mac]) {
    expect(restartMode("ws", true, opts)).toBe("service");
    expect(restartMode("ws", false, opts)).toBe("unsupported");
    expect(restartMode("different", true, opts)).toBe("unsupported");
  }
  expect(restartMode("ws", true, { ...linux, cgroup: "0::/system.slice/kmalu.ws.service" })).toBe("unsupported");
  expect(restartMode("ws", false, { ...mac, env: { XPC_SERVICE_NAME: "com.example.runner" } })).toBe("unsupported");
  expect(restartMode("ws", false, { ...mac, env: { XPC_SERVICE_NAME: "0" } })).toBe("detached");
  expect(restartMode("renamed", false, mac)).toBe("unsupported");
  expect(restartMode("ws", false, { ...linux, cgroup: "0::/system.slice/workspace.service" })).toBe("unsupported");
  expect(restartMode("ws", false, { ...linux, cgroup: "" })).toBe("detached");
});

test("daemon checks never overlap, back off under contention and retry other failures without logging subprocess text", async () => {
  jest.useFakeTimers();
  const controller = new AbortController();
  const slow = Promise.withResolvers<number>();
  const messages: string[] = [];
  let calls = 0;
  try {
    scheduleChecks(controller.signal, async () => {
      if (++calls === 1) throw new InstallationBusy();
      if (calls === 2) throw new Error("private subprocess text");
      return slow.promise;
    }, line => messages.push(line));
    await Promise.resolve();
    jest.advanceTimersByTime(1999);
    expect(calls).toBe(1);
    jest.advanceTimersByTime(1);
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toContain("private");
    const period = 6 * 3_600_000;
    jest.advanceTimersByTime(period - 1);
    expect(calls).toBe(2);
    jest.advanceTimersByTime(period * 2);
    expect(calls).toBe(3);
    controller.abort();
    slow.resolve(1000);
    await slow.promise;
    await Promise.resolve();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    controller.abort();
    jest.useRealTimers();
  }
});

test("an unconfirmed detached replacement only needs recovery if its socket is down", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "auto-update-pending"), "2026.01.10");
  const child = { exitCode: null, signalCode: null };
  for (const answering of [true, false]) {
    expect(await needsRecovery(child, dir, async () => answering, () => {}, 0)).toBe(!answering);
  }
});

test("managed boot recovers its own version if another workspace published before the active link was made", async () => {
  const dir = tmp();
  const path = join(dir, "kmalu");
  const active = join(dir, "active");
  const previous = previousExec(path);
  const old = "kmalu 2026.01.9 (build 7, abc1234)";
  for (const file of [path, active, previous]) {
    const version = file === previous ? old : old.replace(".9", ".10");
    writeFileSync(file, `#!/bin/sh\necho '${version}'\n`, { mode: 0o700 });
  }
  const signal = new AbortController().signal;
  await ensureFallback(path, active, old, signal);
  expect(statSync(active).ino).toBe(statSync(previous).ino);
  await expect(ensureFallback(path, active, old.replace(".9", ".8"), signal)).rejects.toThrow("restart the service manually");
});

test("a failed service pin refresh preserves the working fallback", () => {
  const dir = tmp();
  const active = join(dir, "active");
  writeFileSync(active, "previous");
  const inode = statSync(active).ino;
  expect(() => replacePin(join(dir, "missing"), active)).toThrow();
  expect(statSync(active).ino).toBe(inode);
});
