// File locks with flock(2). The kernel drops a lock when its process ends, so a crash never leaves a stale lock.
// Lock files stay on disk on purpose: deleting one would let two processes lock two different files.
import { dlopen } from "bun:ffi";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

const { symbols: libc } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  flock: { args: ["i32", "i32"], returns: "i32" },
});
const LOCK_EX_NB = 2 | 4;

const inside = new Set<string>();

/** Run a short, synchronous critical section under an exclusive lock. May be nested in one process. */
export function withLock<T>(path: string, fn: () => T, timeoutMs = 10_000): T {
  if (inside.has(path)) return fn();
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a+");
  try {
    const deadline = Date.now() + timeoutMs;
    while (libc.flock(fd, LOCK_EX_NB) !== 0) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for the lock ${path}`);
      Bun.sleepSync(10);
    }
    inside.add(path);
    return fn();
  } finally {
    inside.delete(path);
    closeSync(fd);
  }
}

/**
 * Take an exclusive lock and keep it until `release()` or the process ends (the profile lock: one daemon per
 * workspace). Returns null at once when another process holds it.
 */
export function holdLock(path: string): { release(): void } | null {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a+");
  if (libc.flock(fd, LOCK_EX_NB) !== 0) {
    closeSync(fd);
    return null;
  }
  let open = true;
  return {
    release() {
      if (!open) return;
      open = false;
      closeSync(fd);
    },
  };
}
