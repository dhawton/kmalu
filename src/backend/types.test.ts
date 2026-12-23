import { expect, test } from "bun:test";
import type { FailReason } from "./types";

test("fail reasons are stable", () => {
  const r: FailReason[] = ["rate_limit", "quota", "out_of_credits", "auth", "crash", "timeout", "refused", "other"];
  expect(r.length).toBe(8);
});
