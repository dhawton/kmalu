import type { Header, Question } from "./model";
import { clean, clip, wrap } from "./markdown";
export { wrap } from "./markdown";

export function headerLine(h: Header, width: number): string {
  const model = h.model ?? "no model";
  const text = `${h.agent} | ${h.role} | ${model} | ${stateWord(h.state)}`;
  return clip(clean(text).replaceAll("\n", " "), width);
}

export function stateWord(s: Header["state"]): string {
  switch (s) {
    case "working":
      return "working";
    case "waiting_ask":
    case "waiting_dialog":
      return "waiting";
    case "idle":
      return "idle";
    case "failed":
      return "failed";
  }
}

/** The box for an open question. Every returned line is at most `width` columns. */
export function questionBox(q: Question, width: number, more = 0): string[] {
  const inner = Math.max(width - 4, 4);
  const body: string[] = [...wrap(q.text, inner)];
  if (q.approval) {
    body.push("", "y = yes, n = no");
  } else if (q.options.length) {
    body.push("");
    q.options.forEach((o, i) => body.push(...wrap(`${i + 1}) ${o}`, inner - 3).map((l, j) => (j ? `   ${l}` : l))));
    body.push("", `Press 1-${q.options.length}, or type your own answer and Enter.`);
  } else {
    body.push("", "Type your answer and Enter.");
  }
  if (more > 0) body.push(`(${more} more question${more === 1 ? "" : "s"} waiting)`);
  const bar = `+${"-".repeat(width - 2)}+`;
  return [bar, ...body.map((l) => `| ${l + " ".repeat(Math.max(0, inner - Bun.stringWidth(l)))} |`), bar];
}
