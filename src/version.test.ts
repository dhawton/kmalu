import { expect, test } from "bun:test";
import { nextVersion } from "../scripts/release";
import { formatVersion } from "./version";

const january = new Date("2026-01-31T23:59:59Z");

test("increments the highest MICRO in the current UTC month", () => {
  expect(nextVersion(["v2026.01.10", "v2026.01.2"], january)).toBe("2026.01.11");
});

test("starts at zero in a new UTC month", () => {
  const february = new Date("2026-02-01T00:30:00+00:00");
  expect(nextVersion(["v2026.01.10"], february)).toBe("2026.02.0");
});

test("starts at zero with no tags", () => {
  expect(nextVersion([], january)).toBe("2026.01.0");
});

test("ignores tags outside the current CalVer format and month", () => {
  expect(nextVersion([
    "v2025.01.9", "v2026.02.9", "v2026.1.9", "v2026.01.09",
    "v2026.01.9-rc1", "2026.01.9", "v2026.01.2",
  ], january)).toBe("2026.01.3");
});

test("formats release and development version output", () => {
  expect(formatVersion({ version: "2026.01.3", build: "57", commit: "abc1234" }))
    .toBe("kmalu 2026.01.3 (build 57, abc1234)");
  expect(formatVersion({ version: "dev", build: "local", commit: "abc1234" }))
    .toBe("kmalu dev (build local, abc1234)");
});
