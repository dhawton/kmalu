import type { Header, Question } from "./model";
import { clean, clip, wrap, type Soft } from "./markdown";
export { wrap } from "./markdown";

export const idleFrames = ["✧", "✦", "✷", "✦"];

export function headerLine(h: Header, width: number, open = 0, reconnecting = false, idleFrame?: number, updateAvailable = false): string {
  const orchestrator = h.role === "orchestrator";
  const agent = orchestrator ? "kmalu" : clean(h.agent).replaceAll("\n", " ");
  const identity = clean(`${agent} | ${h.role} | ${h.model ?? "no model"}`).replaceAll("\n", " ");
  const state = h.state === "idle" && idleFrame !== undefined ? idleFrames[idleFrame]! : stateWord(h.state);
  const status = [state];
  if (orchestrator) status.push(`${open} open`);
  if (reconnecting) status.push("reconnecting");
  const suffix = status.join(" | ");
  const notice = "Update available";
  const noticeWidth = Bun.stringWidth(notice);
  let room = width - Bun.stringWidth(suffix) - 3;
  // Only shorten the role/model for the notice. Preserve the agent and full status.
  const showNotice = updateAvailable && room >= Bun.stringWidth(agent) + noticeWidth + 2;
  if (showNotice) room -= noticeWidth + 2;
  if (room >= Bun.stringWidth(agent)) {
    const prefix = room >= Bun.stringWidth(agent) + 5 ? clip(identity, room) : agent;
    const left = `${prefix} | ${suffix}`;
    return showNotice ? left + " ".repeat(width - Bun.stringWidth(left) - noticeWidth) + notice : left;
  }
  // Compact separators first, then prioritize reconnect and pending questions over the state.
  if (orchestrator && !open) status.splice(1, 1);
  while (status.length > 1 && Bun.stringWidth(`${agent} ${status.join(" ")}`) > width) status.shift();
  const compact = status.join(" ");
  const left = width - Bun.stringWidth(compact) - 1;
  return left > 1 ? `${clip(agent, left)} ${compact}` : clip(compact, width);
}

export function stateWord(s: Header["state"]): string {
  switch (s) {
    case "working":
      return "working";
    case "waiting_ask":
    case "waiting_dialog":
      return "waiting";
    case "idle":
      return "ready";
    case "failed":
      return "failed";
  }
}

/**
 * A drawn question box and what a selection in it copies. `text[i]` is the text of `rows[i]` at the same columns,
 * without the frame ("" for a frame row). `soft[i]` says how the row goes on from the row above it. The text is in
 * the columns `left`..`right` (both included).
 */
export interface Box {
  rows: string[];
  text: string[];
  soft: Soft[];
  left: number;
  right: number;
}

/** The box for an open question, with the text that a selection copies. Every row is at most `width` columns. */
export function questionRows(q: Question, width: number, more = 0): Box {
  const inner = width < 8 ? width : width - 4;
  const body: string[] = [];
  const soft: Soft[] = [];
  // `indent`: the columns before the text of each row after the first one.
  const add = (text: string, room = inner, indent = "") => {
    const own: Soft[] = [];
    wrap(text, room, undefined, own).forEach((line, i) => {
      // A row wider than the box (a wide character in a very narrow box) is cut again, as hard rows.
      const parts = Bun.stringWidth((i ? indent : "") + line) > inner ? wrap((i ? indent : "") + line, inner) : [(i ? indent : "") + line];
      parts.forEach((part, k) => {
        body.push(part);
        soft.push(own[i] && !k ? { join: own[i]!.join, skip: indent.length } : null);
      });
    });
  };
  add(q.text);
  if (q.approval) {
    add("");
    add("Type y (yes) or n (no), then Enter.");
  } else if (q.options.length) {
    add("");
    const indent = inner >= 6 ? "   " : "";
    q.options.forEach((o, i) => add(`${i + 1}) ${o}`, inner - indent.length, indent));
    add("");
    add(`Type 1-${q.options.length} or your own answer, then Enter.`);
  } else {
    add("");
    add("Type your answer and Enter.");
  }
  if (more > 0) add(`(${more} more question${more === 1 ? "" : "s"} waiting)`);
  if (width < 8) return { rows: body, text: body, soft, left: 0, right: Infinity };
  const bar = `+${"-".repeat(width - 2)}+`;
  return {
    rows: [bar, ...body.map((l) => `| ${l + " ".repeat(inner - Bun.stringWidth(l))} |`), bar],
    text: ["", ...body.map(l => "  " + l), ""],
    soft: [null, ...soft.map(s => s && { join: s.join, skip: s.skip + 2 }), null],
    left: 2,
    right: width - 3,
  };
}

/** The box for an open question. Every returned line is at most `width` columns. */
export function questionBox(q: Question, width: number, more = 0): string[] {
  return questionRows(q, width, more).rows;
}

/**
 * The answer that Enter sends for the typed `text`, or null when the text is no answer. A number alone is that
 * option. For a yes/no approval, y and n are yes and no. All other text goes as typed, so "1 but ..." is possible.
 */
export function answerText(q: Pick<Question, "options" | "approval">, text: string): string | null {
  const t = text.trim();
  if (q.approval) return /^(y|yes)$/i.test(t) ? "yes" : /^(n|no)$/i.test(t) ? "no" : null;
  if (!t) return null;
  return /^[1-9]$/.test(t) && q.options[Number(t) - 1] !== undefined ? q.options[Number(t) - 1]! : text;
}
