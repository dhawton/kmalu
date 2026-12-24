import { expect, test } from "bun:test";
import { isBadCall } from "./bad-calls";

test("malformed calls count as bad calls", () => {
  for (const out of [
    "unknown tool task_strat",
    "bad input for task_start: project: Required",
    "<tool_use_error>InputValidationError: Bash failed due to the following issue: command is missing</tool_use_error>",
    "<tool_use_error>Error: No such tool available: Bassh</tool_use_error>",
    "MCP error -32602: Invalid arguments for tool order",
    "failed to parse function arguments: missing field `cmd`",
    "The arguments provided to the tool are invalid: path is required",
    "Model tried to call unavailable tool 'grepp'",
  ]) expect(isBadCall(out)).toBe(true);
});

test("a tool that ran and failed is not a bad call", () => {
  for (const out of [
    "Exit code 1\ngrep: no match",
    "Exit code 128\nfatal: not a git repository",
    "<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>",
    "<tool_use_error>String to replace not found in file.</tool_use_error>",
    "ls: cannot access 'x': No such file or directory",
    "task_start failed: worktree is dirty",
    "Approval declined",
    "",
  ]) expect(isBadCall(out)).toBe(false);
});
