// Mouse text selection in `kmalu view`: find the cells of a rendered row by display column, paint the selected ones
// in reverse video, and copy plain text with OSC 52. Rows may hold SGR styles and OSC 8 links; columns count only
// what the terminal shows, so wide characters (CJK, emoji) take two columns.
import type { Soft } from "./markdown";

/** A place in the transcript: a rendered row (not a screen row) and a display column, both 0-based. */
export interface Point {
  line: number;
  col: number;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// OSC (links), CSI (styles) and any other two-byte escape.
const ESCAPE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\s\S]/g;

interface Cell {
  text: string;
  col: number;
  width: number;
}

/** The graphemes of a row without its escapes, each with its first column and its width in columns. */
export function cells(row: string): Cell[] {
  const out: Cell[] = [];
  let col = 0;
  for (const { segment } of graphemes.segment(Bun.stripANSI(row))) {
    const width = Bun.stringWidth(segment);
    out.push({ text: segment, col, width });
    col += width;
  }
  return out;
}

/** True when a cell shows in the columns from..to (both included). A wide character counts when either half does. */
const inside = (c: Cell, from: number, to: number) => c.col <= to && c.col + Math.max(1, c.width) - 1 >= from;

/** The plain text of a row in the columns from..to (both included). */
export function columns(row: string, from: number, to: number): string {
  return cells(row).filter(c => inside(c, from, to)).map(c => c.text).join("");
}

/** The row with the columns from..to in reverse video. Styles and links of the row stay as they are. */
export function highlight(row: string, from: number, to: number): string {
  let out = "";
  let col = 0;
  let state = "before" as "before" | "in" | "after";
  const text = (part: string) => {
    for (const { segment } of graphemes.segment(part)) {
      const width = Bun.stringWidth(segment);
      const hit = inside({ text: segment, col, width }, from, to);
      if (hit && state === "before") {
        out += "\x1b[7m";
        state = "in";
      } else if (!hit && state === "in") {
        out += "\x1b[27m";
        state = "after";
      }
      out += segment;
      col += width;
    }
  };
  let at = 0;
  for (const m of row.matchAll(ESCAPE)) {
    text(row.slice(at, m.index));
    out += m[0];
    // A reset inside the selection also ends the reverse video: turn it on again.
    if (state === "in" && m[0].startsWith("\x1b[") && m[0].endsWith("m")) out += "\x1b[7m";
    at = m.index + m[0].length;
  }
  text(row.slice(at));
  return state === "in" ? out + "\x1b[27m" : out;
}

const WORD = /^[\p{L}\p{N}\p{M}_\-./~:@#%+=?&]+$/u;

/** The columns of the word at `col` (both included), or null when the cell holds no word. */
export function wordAt(row: string, col: number): [number, number] | null {
  const list = cells(row);
  let i = list.findIndex(c => inside(c, col, col));
  if (i < 0 || !WORD.test(list[i]!.text)) return null;
  let j = i;
  while (i > 0 && WORD.test(list[i - 1]!.text)) i--;
  while (j + 1 < list.length && WORD.test(list[j + 1]!.text)) j++;
  return [list[i]!.col, list[j]!.col + Math.max(1, list[j]!.width) - 1];
}

/** The two ends of a selection, first one first. */
export function ordered(a: Point, b: Point): [Point, Point] {
  return a.line < b.line || (a.line === b.line && a.col <= b.col) ? [a, b] : [b, a];
}

/**
 * The plain text from `a` to `b` (both included). Trailing spaces of each row go. A row that goes on from the row
 * above (a soft wrap) joins it with the text the wrap took out; any other row starts a new line. The first
 * `margin(line)` columns of a row are a frame, not text.
 */
export function selectedText(a: Point, b: Point, row: (line: number) => string, soft: (line: number) => Soft, margin: (line: number) => number = () => 0): string {
  const [start, end] = ordered(a, b);
  let out = "";
  for (let line = start.line; line <= end.line; line++) {
    const wrap = line > start.line ? soft(line) : null;
    const from = Math.max(line === start.line ? start.col : 0, wrap?.skip ?? 0, margin(line));
    const to = line === end.line ? end.col : Infinity;
    const piece = columns(row(line), from, to).replace(/ +$/, "");
    out += line === start.line ? piece : (wrap ? wrap.join : "\n") + piece;
  }
  return out;
}

/** OSC 52: put `text` on the system clipboard through the terminal. */
export function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
}

/** How many characters (graphemes) a text has, as people count them. */
export function characters(text: string): number {
  let n = 0;
  for (const _ of graphemes.segment(text)) n++;
  return n;
}
