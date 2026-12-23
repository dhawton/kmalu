// Treat terminal input as data. Only the renderer and bundled logo may emit escapes.
export function clean(text: string): string {
  return Bun.stripANSI(text).replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

export function paint(text: string, style: string, color: boolean): string {
  return color && style && text ? `\x1b[${style}m${text}\x1b[0m` : text;
}

const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function clip(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  let result = "";
  for (const { segment } of segments.segment(text)) {
    width -= Bun.stringWidth(segment);
    if (width < 1) break;
    result += segment;
  }
  return result + "…";
}

interface Span { text: string; style: string; atomic?: boolean }

function inline(raw: string, base: string): Span[] {
  const spans: Span[] = [];
  let start = 0;
  for (const m of raw.matchAll(/`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)|\*\*(.+?)\*\*|__(.+?)__|\*([^*]+)\*|\b_([^_]+)_\b/g)) {
    spans.push({ text: raw.slice(start, m.index), style: base });
    const [, code, label, url, bold, strong, italic, em] = m;
    if (code) spans.push({ text: code, style: "33", atomic: true });
    else if (label) spans.push({ text: label, style: "4" }, { text: " " + url, style: "2" });
    else spans.push({ text: (bold ?? strong ?? italic ?? em)!, style: bold || strong ? "1" : "3" });
    start = m.index + m[0].length;
  }
  spans.push({ text: raw.slice(start), style: base });
  return spans;
}

// Delay spaces until the next word. Only a token wider than the pane needs splitting.
function layout(spans: Span[], width: number, color: boolean): string[] {
  const rows: string[] = [];
  let row = "", gap = "", used = 0;
  for (const { text, style, atomic } of spans) {
    // Paint each span once per row so its internal spaces share the style.
    let run = "";
    function flush() {
      rows.push(row + paint(run, style, color));
      row = run = gap = "";
      used = 0;
    }
    for (const word of atomic ? [text] : text.split(/( +)/)) {
      if (!word) continue;
      if (!atomic && word.startsWith(" ")) {
        gap += word;
        continue;
      }
      const size = Bun.stringWidth(word);
      if (used && used + gap.length + size > width) flush();
      const spaces = gap.slice(0, Math.max(0, width - used - size));
      if (run) run += spaces;
      else row += spaces;
      used += spaces.length;
      gap = "";
      if (size <= width) {
        run += word;
        used += size;
      } else {
        for (const { segment } of segments.segment(word)) {
          const glyph = Bun.stringWidth(segment) > width ? "…" : segment;
          const n = Bun.stringWidth(glyph);
          if (used + n > width) flush();
          run += glyph;
          used += n;
        }
      }
    }
    row += paint(run, style, color);
  }
  return [...rows, row];
}

export function wrap(text: string, width: number): string[] {
  return clean(text).split("\n").flatMap(raw => layout([{ text: raw, style: "" }], width, false));
}

export function markdown(raw: string, width: number, color: boolean, fenced: boolean) {
  const text = clean(raw);
  if (/^\s*```/.test(text)) {
    const rule = width < 2 ? "─" : fenced ? "└" + "─".repeat(width - 2) + "┘" : "┌" + "─".repeat(width - 2) + "┐";
    return { rows: [paint(rule, "2", color)], fenced: !fenced };
  }
  if (fenced) {
    if (width < 6) return { rows: wrap(text, width), fenced };
    const rows = wrap(text, width - 4).map(line =>
      paint("│ " + line + " ".repeat(width - 4 - Bun.stringWidth(line)) + " │", "2", color));
    return { rows, fenced };
  }
  // Some streams concatenate assistant blocks without a delimiter. Recover
  // a Markdown block marker glued to sentence punctuation, even across deltas.
  // Leave literal code alone and never treat a delta itself as a line break.
  const blocks = text.replace(/`[^`]*`|(?<!\d)[.!?](?=(?:[-*+]|\d+[.)]|#{1,6}|>)\s)/g,
    token => token.startsWith("`") ? token : token + "\n");
  return { rows: blocks.split("\n").flatMap(line => paragraph(line, width, color)), fenced };
}

function paragraph(text: string, width: number, color: boolean): string[] {
  const match = /^(\s*)(#{1,6}|[-*+]|\d+[.)]|>)\s+/.exec(text);
  const marker = match?.[2] ?? "";
  const heading = marker.startsWith("#");
  const quote = marker === ">";
  const prefix = !marker || heading ? "" : match![1]! + (quote ? "│" : marker.length === 1 ? "•" : marker) + " ";
  const lead = prefix.length <= width - 4 ? prefix : "";
  const spans = inline(text.slice(match?.[0].length ?? 0), heading ? "1;36" : quote ? "2" : "");
  return layout(spans, width - lead.length, color).map((line, i) =>
    (i && !quote ? " ".repeat(lead.length) : paint(lead, "2", color)) + line);
}
