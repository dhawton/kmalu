import { linkify } from "./links";

/** Turn PR and issue references into OSC 8 hyperlinks. `repo` lets a bare "#123" link; null: never guess one. */
export type Links = { repo: string | null } | null | undefined;

// Treat terminal input as data. Only the renderer and bundled logo may emit escapes.
export function clean(text: string): string {
  return Bun.stripANSI(text).replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

export function paint(text: string, style: string, color: boolean): string {
  return color && style && text ? `\x1b[${style}m${text}\x1b[0m` : text;
}

/** An OSC 8 hyperlink. The terminal shows `text`; the escapes take no columns. Only plain printable URLs. */
export function hyperlink(text: string, url: string | undefined): string {
  return text && url && /^[\x21-\x7e]+$/.test(url) ? `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\` : text;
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

interface Span { text: string; style: string; atomic?: boolean; url?: string }

/**
 * How a row goes on from the row above it. `join` is the text the wrap took out (the spaces at the break, or "" when
 * a word was cut), and the first `skip` columns of the row are indent, not text. Null: the row starts a new line.
 * Copying a selection uses it to join one wrapped line again.
 */
export type Soft = { join: string; skip: number } | null;

/** The URLs that one line already shows as text, or (`list`) the references of a table, to show under it. */
interface Shown { urls: Set<string>; list?: Map<string, string> }

/**
 * `text` as spans, with each reference a span of its own that carries its URL. Not every terminal opens an OSC 8
 * link (a multiplexer or an SSH hop can drop it), but most open a URL that they can read. Thus a short reference
 * ("owner/repo#12", "#12") also gets its URL as text after it, one time for each line. A table keeps its cells short:
 * `shown.list` gets each reference, and the table shows the URLs below its box.
 */
function allRefs(text: string, style: string, links: Links, shown: Shown = { urls: new Set() }): Span[] {
  if (!links) return [{ text, style }];
  return linkify(text, links.repo, !!shown.list).flatMap((p): Span[] => {
    if (!p.url) return [{ text: p.text, style }];
    const ref: Span = { text: p.text, style: style ? `${style};4` : "4", url: p.url };
    if (p.text === p.url) shown.urls.add(p.url);
    else if (shown.list) shown.list.set(p.url, shown.list.get(p.url) ?? p.text);
    if (shown.list || shown.urls.has(p.url)) return [ref];
    shown.urls.add(p.url);
    return [ref, { text: " " + p.url, style: "2", url: p.url }];
  });
}

function inline(raw: string, base: string, links?: Links, list?: Map<string, string>): Span[] {
  const spans: Span[] = [];
  const shown: Shown = { urls: new Set(), list };
  const refs = (text: string, style: string, links: Links) => allRefs(text, style, links, shown);
  let start = 0;
  for (const m of raw.matchAll(/`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)|\*\*(.+?)\*\*|__(.+?)__|\*([^*]+)\*|\b_([^_]+)_\b/g)) {
    spans.push(...refs(raw.slice(start, m.index), base, links));
    const [, code, label, url, bold, strong, italic, em] = m;
    if (code) spans.push({ text: code, style: "33", atomic: true });
    else if (label) spans.push({ text: label, style: "4" }, { text: " " + url, style: "2" });
    else spans.push(...refs((bold ?? strong ?? italic ?? em)!, bold || strong ? "1" : "3", links));
    start = m.index + m[0].length;
  }
  spans.push(...refs(raw.slice(start), base, links));
  return spans;
}

// Delay spaces until the next word. Only a token wider than the pane needs splitting. `soft` gets one entry per row.
function layout(spans: Span[], width: number, color: boolean, soft: Soft[] = []): string[] {
  const rows: string[] = [];
  let row = "", gap = "", used = 0;
  soft.push(null);
  for (const { text, style, atomic, url } of spans) {
    // Paint each span once per row so its internal spaces share the style.
    let run = "";
    function flush(join: string) {
      rows.push(row + hyperlink(paint(run, style, color), url));
      soft.push({ join, skip: 0 });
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
      if (used && used + gap.length + size > width) flush(gap);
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
          if (used + n > width) flush("");
          run += glyph;
          used += n;
        }
      }
    }
    row += hyperlink(paint(run, style, color), url);
  }
  return [...rows, row];
}

export function wrap(text: string, width: number, links?: Links, soft: Soft[] = []): string[] {
  return clean(text).split("\n").flatMap(raw => layout(allRefs(raw, "", links), width, false, soft));
}

export function markdown(raw: string, width: number, color: boolean, fenced: boolean, links?: Links): { rows: string[]; fenced: boolean; soft: Soft[] } {
  const text = clean(raw);
  const hard = (rows: string[], fenced: boolean) => ({ rows, fenced, soft: rows.map(() => null) });
  // A code block has a rule above and below, and nothing beside its rows: a selection (the view's or the terminal's)
  // then holds the code alone, ready to paste.
  if (/^\s*```/.test(text)) return hard([paint("─".repeat(Math.max(1, width)), "2", color)], !fenced);
  if (fenced) {
    // A wrapped code row copies as one line, like a wrapped paragraph.
    const soft: Soft[] = [];
    return { rows: wrap(text, width, undefined, soft).map(line => paint(line, "33", color)), fenced, soft };
  }
  // Some streams concatenate assistant blocks without a delimiter. Recover
  // a Markdown block marker glued to sentence punctuation, even across deltas.
  // Leave literal code alone and never treat a delta itself as a line break.
  const blocks = text.replace(/`[^`]*`|(?<!\d)[.!?](?=(?:[-*+]|\d+[.)]|#{1,6}|>)\s)/g,
    token => token.startsWith("`") ? token : token + "\n");
  const soft: Soft[] = [];
  return { rows: blocks.split("\n").flatMap(line => paragraph(line, width, color, links, soft)), fenced, soft };
}

function paragraph(text: string, width: number, color: boolean, links?: Links, soft: Soft[] = []): string[] {
  const match = /^(\s*)(#{1,6}|[-*+]|\d+[.)]|>)\s+/.exec(text);
  const marker = match?.[2] ?? "";
  const heading = marker.startsWith("#");
  const quote = marker === ">";
  const prefix = !marker || heading ? "" : match![1]! + (quote ? "│" : marker.length === 1 ? "•" : marker) + " ";
  const lead = prefix.length <= width - 4 ? prefix : "";
  const spans = inline(text.slice(match?.[0].length ?? 0), heading ? "1;36" : quote ? "2" : "", links);
  const own: Soft[] = [];
  const rows = layout(spans, width - lead.length, color, own);
  soft.push(...own.map(s => s && { ...s, skip: lead.length }));
  return rows.map((line, i) =>
    (i && !quote ? " ".repeat(lead.length) : paint(lead, "2", color)) + line);
}

// ---- tables ---------------------------------------------------------------------------------------------------------

const SEPARATOR = /^\s*\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?\s*)?\|?\s*$/;

/** A line that can be a table row: it has a cell border. */
export const isTableRow = (line: string) => /\|/.test(line) && !/^\s*```/.test(line);
/** The line under a table header: `---|---`, `| :-- | --: |`. */
export const isTableSeparator = (line: string) => SEPARATOR.test(line) && line.includes("-");

function cells(line: string): string[] {
  // Split on "|" outside `code`. "\|" is a literal pipe.
  const parts: string[] = [];
  let cell = "", code = false;
  const text = clean(line).trim();
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && text[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (ch === "|" && !code) {
      parts.push(cell.trim());
      cell = "";
    } else {
      if (ch === "`") code = !code;
      cell += ch;
    }
  }
  parts.push(cell.trim());
  if (parts[0] === "") parts.shift();
  if (parts.length && parts.at(-1) === "") parts.pop();
  return parts;
}

/**
 * Draw a Markdown table (header, separator, rows) in a box that fits `width`. Long cells wrap inside their column.
 * When even a narrow box does not fit, each row prints as "header: value" lines. The URL of each short reference in
 * the box is on a row of its own below the box, where a column cannot break it.
 */
export function table(lines: string[], width: number, color: boolean, links?: Links): string[] {
  const head = cells(lines[0]!);
  const body = lines.slice(2).map(cells);
  const n = Math.max(head.length, ...body.map(r => r.length));
  const rows = [head, ...body].map(r => Array.from({ length: n }, (_, i) => r[i] ?? ""));
  // The box keeps each reference short. `list` gets the references in reading order, for the URL rows below the box.
  const list = new Map<string, string>();
  for (const r of rows) for (const cell of r) inline(cell, "", links, list);
  const natural = Array.from({ length: n }, (_, i) =>
    Math.max(1, ...rows.map(r => Bun.stringWidth(inline(r[i]!, "", links, list).map(s => s.text).join("")))));
  // Fit. Each column first gets its longest word (so no word breaks), then all columns grow evenly to a level, each
  // up to its natural width.
  const room = width - (3 * n + 1);
  if (room < 4 * n) {
    return rows.slice(1).flatMap((r, k) => [
      ...(k ? [""] : []),
      ...r.flatMap((cell, i) => paragraph(`**${rows[0]![i] || i + 1}:** ${cell}`, width, color, links)),
    ]);
  }
  const words = Array.from({ length: n }, (_, i) => Math.min(natural[i]!,
    Math.max(1, ...rows.flatMap(r => inline(r[i]!, "", links, list).flatMap(s => s.atomic ? [s.text] : s.text.split(/\s+/)).map(t => Bun.stringWidth(t))))));
  // Too many long words: shrink the longest ones first, so short columns (ids, names) stay whole.
  while (words.reduce((a, b) => a + b, 0) > room) {
    const big = words.indexOf(Math.max(...words));
    words[big] = Math.max(1, words[big]! - 1);
  }
  const at = (level: number) => natural.map((m, i) => Math.max(words[i]!, Math.min(m, level)));
  let lo = 0, hi = Math.max(...natural);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (at(mid).reduce((a, b) => a + b, 0) <= room) lo = mid;
    else hi = mid - 1;
  }
  const cols = at(lo);
  const border = (l: string, m: string, r: string) => paint(l + cols.map(c => "─".repeat(c + 2)).join(m) + r, "2", color);
  const bar = paint("│", "2", color);
  const draw = (r: string[], style: string) => {
    const wrapped = r.map((cell, i) => layout(inline(cell, style, links, list), cols[i]!, color));
    const height = Math.max(...wrapped.map(w => w.length));
    return Array.from({ length: height }, (_, y) =>
      bar + wrapped.map((w, i) => " " + (w[y] ?? "") + " ".repeat(Math.max(0, cols[i]! - Bun.stringWidth(w[y] ?? ""))) + " ").join(bar) + bar);
  };
  const drawn = rows.slice(1).map(r => draw(r, ""));
  const tall = drawn.some(d => d.length > 1);
  return [
    border("┌", "┬", "┐"),
    ...draw(rows[0]!, "1"),
    border("├", "┼", "┤"),
    ...drawn.flatMap((d, k) => (k && tall ? [border("├", "┼", "┤"), ...d] : d)),
    border("└", "┴", "┘"),
    ...[...list].flatMap(([url, label]) => layout([{ text: label, style: "4", url }, { text: " " + url, style: "2", url }], width, color)),
  ];
}
