import type { Role } from "../backend/types";
import type { Bus } from "../bus";
import type { OutwardGuard } from "./guard";
import type { Host } from "./host";

export type JsonSchema = Record<string, unknown>;

export interface ToolOutput {
  text: string;
  isError?: boolean;
}

export type Validation = { ok: true; value: unknown } | { ok: false; error: string };

export interface CallInfo {
  /** Aborts when the client cancels the call (for example an `urgent` order interrupts the turn). */
  signal?: AbortSignal;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  validate(input: unknown): Validation;
  run(input: unknown, call: CallInfo): Promise<ToolOutput>;
}

/** A tool from `[[tools]]` in kmalu.toml: a script that reads JSON on stdin and prints its answer. */
export interface ScriptToolSpec {
  name: string;
  description?: string;
  /** Which roles get the tool. */
  role: Role | Role[];
  command: string[];
  /** The JSON schema of the input, already loaded from the file. */
  schema?: JsonSchema;
  cwd?: string;
  /** An outward tool (GitHub write, mail, issue) waits for the user when `guards.outward_actions = "ask"`. */
  outward?: boolean;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface ToolContext {
  role: Role;
  /** Id of the agent that owns this server. */
  agentId: string;
  bus: Bus;
  host: Host;
  scriptTools?: ScriptToolSpec[];
  guard: OutwardGuard;
  /** How tool text names the person (`owner_name` in kmalu.toml). Default "the user". */
  ownerName?: string;
  task?: { workspace: string; readOnly: boolean };
}
