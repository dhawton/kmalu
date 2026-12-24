import { expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareRelease, viewerCheck, watchUpdates } from "./upgrade-check";

const asset = "kmalu-linux-x64";
const latest = {
  draft: false, prerelease: false, tag_name: "v2026.01.10",
  assets: [{ name: asset, state: "uploaded" }],
};

test("only newer numeric CalVer releases with an uploaded platform binary qualify", () => {
  for (const [current, available] of [
    ["2026.01.9", true], ["2026.01.10", false], ["2026.01.100", false],
    ["2025.12.999", true], ["2026.02.0", false],
  ] as const) {
    expect(compareRelease(current, asset, latest).available).toBe(available);
  }
  expect(compareRelease("2026.01.9", "kmalu-darwin-arm64", latest).available).toBe(false);
  for (const assets of [[], [{ name: asset, state: "starter" }], [{ name: asset + ".zip", state: "uploaded" }]]) {
    expect(compareRelease("2026.01.9", asset, { ...latest, assets }).available).toBe(false);
  }
  for (const changes of [
    { draft: true }, { prerelease: true }, { tag_name: "v2026.13.1" }, { tag_name: "v2026.01.11-rc1" },
    { tag_name: "v2026.01.011" }, { tag_name: "2026.01.11" }, { assets: null },
  ]) {
    expect(() => compareRelease("2026.01.9", asset, { ...latest, ...changes })).toThrow();
  }
  expect(() => compareRelease("dev", asset, latest)).toThrow();
  expect(viewerCheck(true)).toBeUndefined(); // source
  expect(viewerCheck(false)).toBeUndefined();
});

test("automatic checks use gh's shared cache and terminate a stalled lookup", () => {
  const dir = mkdtempSync(join(tmpdir(), "kmalu-check-"));
  try {
    writeFileSync(join(dir, "gh"), `#!/bin/sh
[ "$HANG" = 1 ] && exec /bin/sleep 20
printf '"%s"' "$*"
`, { mode: 0o700 });
    // The lookup that answers gets a long limit: on a busy machine (the full suite) starting the fake gh can take
    // longer than the short limit the stalled lookup needs.
    const check = (hang: string, ms: number) => Bun.spawnSync([process.execPath, "-e", `
      import { fetchRelease } from "./upgrade-check";
      try {
        console.log(await fetchRelease(new AbortController().signal, ${ms}));
      } catch (e) { console.log(e.message); }
    `], { cwd: import.meta.dir, env: { PATH: dir, HANG: hang }, timeout: 15000, stdout: "pipe" });
    expect(check("0", 10000).stdout.toString().trim()).toBe("api --hostname github.com repos/dhawton/kmalu/releases/latest --cache 6h");
    expect(check("1", 200).stdout.toString()).toContain("timed out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checks at startup, retries silently after six hours, never overlaps and cancels on close", async () => {
  jest.useFakeTimers();
  const shown: boolean[] = [];
  let calls = 0;
  let active!: AbortSignal;
  const slow = Promise.withResolvers<boolean>();
  const stop = watchUpdates(async signal => {
    active = signal;
    if (++calls === 1) return true;
    if (calls === 2) throw new Error("offline");
    if (calls === 3) return false;
    return slow.promise;
  }, available => shown.push(available));
  const sixHours = 6 * 3_600_000;
  try {
    await Promise.resolve();
    expect(shown).toEqual([true]);
    jest.advanceTimersByTime(sixHours - 1);
    expect(calls).toBe(1);
    jest.advanceTimersByTime(1);
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(shown).toEqual([true]);
    jest.advanceTimersByTime(sixHours);
    await Promise.resolve();
    expect(shown).toEqual([true, false]);
    jest.advanceTimersByTime(sixHours * 3);
    expect(calls).toBe(4);
    stop();
    expect(active.aborted).toBe(true);
    slow.resolve(true);
    await slow.promise;
    await Promise.resolve();
    expect(shown).toEqual([true, false]);
    expect(jest.getTimerCount()).toBe(0);
    const cancel = watchUpdates(async () => true, () => {});
    await Promise.resolve();
    expect(jest.getTimerCount()).toBe(1);
    cancel();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    stop();
    jest.useRealTimers();
  }
});
