// Which failed tool calls are "bad calls": the model asked for a tool that does not exist, or sent input the tool
// refused. A tool that ran and failed (a shell command with a non-zero exit, a missing file) is not a bad call: models
// run such commands on purpose, and that must not switch the model.

const MALFORMED = [
  // kmalu's own tool server
  /^unknown tool /,
  /^bad input for /,
  // Claude Code
  /InputValidationError/,
  /No such tool available/,
  // MCP servers
  /MCP error -32602/,
  /Invalid arguments for tool/i,
  /Input validation error/i,
  // Codex
  /failed to parse (function |tool )?arguments/i,
  /unsupported call/i,
  // OpenCode
  /arguments provided to the tool are invalid/i,
  /tried to call unavailable tool/i,
];

/** True when a failed tool result says the call itself was malformed. */
export function isBadCall(output: string): boolean {
  const head = output.trimStart().replace(/^<tool_use_error>/, "").slice(0, 2000);
  return MALFORMED.some((re) => re.test(head));
}
