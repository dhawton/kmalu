// The view's own state. The socket adapter turns daemon messages into `ViewEvent`; this file knows nothing about the
// wire format.
import type { AgentState } from "../bus";

export type ViewEvent =
  | { kind: "header"; agent: string; role: string; model: string | null; state: AgentState }
  | { kind: "text"; text: string }
  | { kind: "tool_call"; name: string; input: unknown }
  | { kind: "tool_result"; isError: boolean; output: string }
  | { kind: "notice"; text: string }
  | { kind: "error"; text: string }
  | { kind: "user_input"; text: string }
  /** The user answered a question. Answers in a row print under one "You answered questions" line. */
  | { kind: "answered"; question: string; answer: string }
  | { kind: "turn_end" }
  | { kind: "model"; model: string | null }
  | { kind: "state"; state: AgentState }
  /** A dim line, e.g. input that came from the bus and not from the user. */
  | { kind: "info"; text: string }
  /** Input the user typed while the agent works. It runs at the next turn edge (or now, after Ctrl-C). */
  | { kind: "queued"; text: string }
  /** A question for the user: an `ask_user` or an outward-action approval. */
  | { kind: "question"; id: string; text: string; options: string[]; approval: boolean }
  | { kind: "question_closed"; id: string };

export interface Question {
  id: string;
  text: string;
  options: string[];
  /** yes/no outward-action approval. */
  approval: boolean;
}

export interface Header {
  agent: string;
  role: string;
  model: string | null;
  state: AgentState;
}

export interface ViewState {
  header: Header;
  /** Open questions, oldest first. The first one is shown. */
  questions: Question[];
  /** Streamed text that has no newline yet. */
  partial: string;
  /** The last line printed was an answer, so the next answer joins its group. */
  answering?: boolean;
}

export function initialState(agent: string): ViewState {
  return { header: { agent, role: "?", model: null, state: "idle" }, questions: [], partial: "" };
}

/** One printable line of scrollback, already plain text (no escape codes). `style` lets the screen colour it. */
export interface Line {
  text: string;
  style: "text" | "tool" | "notice" | "error" | "user" | "dim" | "queued";
}

/** Apply an event. Returns the new state and the complete lines to print. */
export function reduce(s: ViewState, ev: ViewEvent): { state: ViewState; lines: Line[] } {
  switch (ev.kind) {
    case "header":
      return { state: { ...s, header: { agent: ev.agent, role: ev.role, model: ev.model, state: ev.state } }, lines: [] };
    case "model":
      return { state: { ...s, header: { ...s.header, model: ev.model } }, lines: [] };
    case "state":
      return { state: { ...s, header: { ...s.header, state: ev.state } }, lines: [] };
    case "text": {
      const all = (s.partial + ev.text).split("\n");
      const partial = all.pop() ?? "";
      return { state: { ...s, partial, answering: s.answering && all.length === 0 }, lines: all.map((text) => ({ text, style: "text" as const })) };
    }
    case "question":
      if (s.questions.some((q) => q.id === ev.id)) return { state: s, lines: [] };
      return { state: { ...s, questions: [...s.questions, { id: ev.id, text: ev.text, options: ev.options, approval: ev.approval }] }, lines: [] };
    case "question_closed":
      return { state: { ...s, questions: s.questions.filter((q) => q.id !== ev.id) }, lines: [] };
    default: {
      // Any other line first flushes a half-written text line, so order stays right.
      const lines: Line[] = s.partial ? [{ text: s.partial, style: "text" }] : [];
      const state: ViewState = { ...s, partial: "" };
      switch (ev.kind) {
        case "tool_call":
          lines.push({ text: `> ${ev.name} ${oneLine(ev.input)}`, style: "tool" });
          break;
        case "tool_result":
          if (ev.isError) lines.push({ text: `  ! ${oneLine(ev.output)}`, style: "error" });
          break;
        case "notice":
          lines.push({ text: `kmalu: ${ev.text.replace(/^(kmalu:\s*)+/, "")}`, style: "notice" });
          break;
        case "error":
          lines.push({ text: `error: ${ev.text}`, style: "error" });
          break;
        case "user_input":
          lines.push({ text: `you: ${ev.text}`, style: "user" });
          break;
        case "answered":
          if (!s.answering || s.partial) lines.push({ text: "You answered questions", style: "user" });
          lines.push({ text: `    ${oneLine(ev.question, 200)} -> ${oneLine(ev.answer, 200)}`, style: "user" });
          break;
        case "info":
          lines.push({ text: ev.text, style: "dim" });
          break;
        case "queued":
          lines.push({ text: `queued you> ${ev.text}`, style: "queued" });
          break;
        case "turn_end":
          break;
      }
      // A line-less event (turn end, a tool that worked) keeps the answer group open.
      state.answering = ev.kind === "answered" || (!!s.answering && lines.length === 0);
      return { state, lines };
    }
  }
}

/** Collapse any value to one line of text. */
export function oneLine(v: unknown, max = 200): string {
  const t = typeof v === "string" ? v : (JSON.stringify(v) ?? "");
  const flat = t.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
