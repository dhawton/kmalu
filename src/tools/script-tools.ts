// Script tools from `[[tools]]`: run the command, pass the input JSON on stdin, return stdout.
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { Role } from "../backend/types";
import type { OutwardGuard } from "./guard";
import type { ScriptToolSpec, ToolDef, Validation } from "./types";

const MAX_OUTPUT = 200_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const ajv = new AjvJsonSchemaValidator();

export function scriptToolRoles(spec: ScriptToolSpec): Role[] {
  return Array.isArray(spec.role) ? spec.role : [spec.role];
}

export function scriptTool(spec: ScriptToolSpec, ctx: { agentId: string; role: Role; guard: OutwardGuard }): ToolDef {
  const inputSchema = spec.schema ?? { type: "object", additionalProperties: true };
  let check: (input: unknown) => { valid: boolean; errorMessage?: string };
  try {
    check = ajv.getValidator(inputSchema as never) as typeof check;
  } catch (e) {
    throw new Error(`tool ${spec.name}: bad input schema: ${(e as Error).message}`);
  }
  if (!spec.command.length) throw new Error(`tool ${spec.name}: empty command`);
  return {
    name: spec.name,
    description: spec.description ?? `Run the script tool ${spec.name}.`,
    inputSchema,
    validate(input): Validation {
      const r = check(input ?? {});
      return r.valid ? { ok: true, value: input ?? {} } : { ok: false, error: r.errorMessage ?? "input does not match the schema" };
    },
    async run(input) {
      if (spec.outward) {
        const wait = ctx.guard.check(spec.name, input, ctx.agentId);
        if (wait) return { text: wait };
      }
      const proc = Bun.spawn(spec.command, {
        cwd: spec.cwd,
        stdin: new Blob([JSON.stringify(input ?? {})]),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ...spec.env, KMALU_AGENT: ctx.agentId, KMALU_ROLE: ctx.role },
      });
      const timer = setTimeout(() => proc.kill(), spec.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      try {
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (code !== 0) {
          return { text: `tool ${spec.name} failed (exit ${code}): ${(err || out).trim().slice(0, 4000)}`, isError: true };
        }
        const text = out.length > MAX_OUTPUT ? out.slice(0, MAX_OUTPUT) + "\n[output cut]" : out;
        return { text: text || "(no output)" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
