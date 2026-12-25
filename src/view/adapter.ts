// Turns daemon protocol messages into the view's own events. The only file (with client.ts) that knows the wire format.
import type { AgentEvent, AgentStatus, OpenQuestion, TranscriptEntry } from "../daemon/protocol";
import { ORCHESTRATOR_ALIASES } from "../daemon/protocol";
import { oneLine, type ViewEvent } from "./model";

export function isOrchestrator(agent: string): boolean {
  return (ORCHESTRATOR_ALIASES as readonly string[]).includes(agent);
}

/** The status entry for the agent the user asked for. "orchestrator" and "orch" mean the same agent. */
export function findAgent(agents: AgentStatus[], name: string): AgentStatus | undefined {
  return agents.find((a) => a.id === name || (isOrchestrator(name) && a.role === "orchestrator"));
}

export function modelName(m: AgentStatus["model"] | null | undefined): string | null {
  if (!m) return null;
  const name = m.effort ? `${m.name} (${m.effort})` : m.name;
  return m.mode ? `${name} · ${m.mode}` : name;
}

export function headerEvent(a: AgentStatus): ViewEvent {
  return { kind: "header", agent: a.id, role: a.role, model: modelName(a.model), state: a.state };
}

export function entryEvents(e: TranscriptEntry): ViewEvent[] {
  switch (e.type) {
    case "user":
      return [{ kind: "user_input", text: oneLine(e.text, 300) }];
    case "assistant":
      return [{ kind: "text", text: `${e.text}\n` }];
    case "tool_call":
      return [{ kind: "tool_call", name: e.name, input: e.input }];
    case "tool_result":
      return [{ kind: "tool_result", isError: !!e.isError, output: e.output }];
    case "model_switch":
      return [{ kind: "notice", text: e.text.replace(/^kmalu:\s*/, "") }];
    case "turn_end":
      return e.stopReason === "error" ? [{ kind: "error", text: e.error ?? "turn failed" }] : [{ kind: "turn_end" }];
    default:
      return [];
  }
}

export function agentEvents(e: AgentEvent): ViewEvent[] {
  switch (e.type) {
    case "turn_start":
      return e.source === "user"
        ? [{ kind: "user_input", text: oneLine(e.input, 300) }]
        : [{ kind: "info", text: `[${e.source}] ${oneLine(e.input, 120)}` }];
    case "text":
      return [{ kind: "text", text: e.text }];
    case "tool_call":
      return [{ kind: "tool_call", name: e.name, input: e.input }];
    case "tool_result":
      return [{ kind: "tool_result", isError: !!e.isError, output: e.output }];
    case "warning":
      return [{ kind: "notice", text: e.message }];
    case "model": {
      const out: ViewEvent[] = [{ kind: "model", model: modelName(e.model) }];
      if (e.text) out.push({ kind: "notice", text: e.text.replace(/^kmalu:\s*/, "") });
      return out;
    }
    case "turn_end":
      return e.stopReason === "error" ? [{ kind: "error", text: e.error ?? "turn failed" }] : [{ kind: "turn_end" }];
    case "state":
      return [{ kind: "state", state: e.state }];
    default:
      return [];
  }
}

/** Approvals, and the guard's "Allow the outward action ...?" with exactly yes / no, show as a yes/no prompt. */
export function questionEvent(q: OpenQuestion): ViewEvent {
  const approval = q.kind === "approval" || (q.options.length === 2 && q.options[0] === "yes" && q.options[1] === "no");
  return { kind: "question", id: q.id, text: q.text, options: approval ? [] : q.options.slice(0, 9), approval };
}
