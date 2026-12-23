import { expect, test } from "bun:test";
import { failedLog } from "./host";

test("failedLog drops the job/step/time prefix, puts failing lines first, keeps the tail", () => {
  const raw = [
    "test\tRun bun test src\t2026-12-23T16:12:03.2344604Z (pass) a [1ms]",
    "test\tRun bun test src\t2026-12-23T16:12:03.3Z \x1b[31m(fail) durable queue > survives a restart [5040.88ms]\x1b[0m",
    "test\tRun bun test src\t2026-12-23T16:12:07.35Z  298 pass",
    "test\tRun bun test src\t2026-12-23T16:12:07.36Z  1 fail",
    "test\tRun bun test src\t2026-12-23T16:12:07.37Z ##[error]Process completed with exit code 1.",
  ].join("\n");
  const out = failedLog(raw, 2);
  expect(out).toBe([
    "== failing lines ==",
    "(fail) durable queue > survives a restart [5040.88ms]",
    "##[error]Process completed with exit code 1.",
    "",
    "== last 2 of 5 lines ==",
    " 1 fail",
    "##[error]Process completed with exit code 1.",
  ].join("\n"));
  expect(failedLog("", 10)).toContain("no failed job log");
});
