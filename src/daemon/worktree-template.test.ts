import { expect, test } from "bun:test";
import { fillWorktree } from "./host";

test("{repo} and {id} are filled in one pass, literally", () => {
  expect(fillWorktree("/wt/{repo}-{id}", "alpha", "t-1")).toBe("/wt/alpha-t-1");
  expect(fillWorktree("/wt/{repo}-{id}", "{id}", "t-1")).toBe("/wt/{id}-t-1");
  expect(fillWorktree("/wt/{repo}-{id}", "a$&b$1$$", "t-1")).toBe("/wt/a$&b$1$$-t-1");
  expect(fillWorktree("/wt/{id}", "x", "t-1")).toBe("/wt/t-1");
});
