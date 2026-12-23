// Pure text layout: wrapping, the header line and the question box. No I/O.
import type { Header, Line, Question } from "./model";

/** Wrap one line to `width` columns, breaking at spaces when it can. Keeps leading indent on continuation lines. */
export function wrap(text: string, width: number): string[] {
  if (width < 8) width = 8;
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    let line = raw.replace(/\t/g, "  ");
    if ([...line].length <= width) {
      out.push(line);
      continue;
    }
    const indent = /^\s*/.exec(line)?.[0] ?? "";
    const pad = indent.length < width / 2 ? indent : "";
    let first = true;
    while ([...line].length > width) {
      const chars = [...line];
      const room = width;
      let cut = chars.slice(0, room).join("").lastIndexOf(" ");
      if (cut <= pad.length) cut = chars.slice(0, room).join("").length;
      out.push(line.slice(0, cut).trimEnd());
      line = pad + line.slice(cut).trimStart();
      first = false;
    }
    if (line.trim() || first) out.push(line);
  }
  return out;
}

export function headerLine(h: Header, width: number): string {
  const model = h.model ?? "no model";
  const text = `${h.agent} | ${h.role} | ${model} | ${stateWord(h.state)}`;
  const chars = [...text];
  return chars.length > width ? `${chars.slice(0, width - 1).join("")}…` : text;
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
  return [bar, ...body.map((l) => `| ${l.padEnd(inner)} |`), bar];
}

export function plainLines(lines: Line[], width: number): { text: string; style: Line["style"] }[] {
  return lines.flatMap((l) => wrap(l.text, width).map((text) => ({ text, style: l.style })));
}
