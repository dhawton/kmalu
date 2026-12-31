import type { Header, Line, Question } from "./model";
import { clean, clip, isTableRow, isTableSeparator, markdown, paint, table, wrap, type Links, type Soft } from "./markdown";
import { headerLine, idleFrames, questionRows, type Box } from "./render";
import { characters, highlight, ordered, osc52, selectedText, wordAt, type Point } from "./select";
import type { MouseType } from "./input";

const ESC = "\x1b[";
// "queued" is a plain gray (not faint), so waiting input stands out from tool and bus lines.
const styles = { tool: "2", notice: "33", error: "31", user: "36", dim: "2", queued: "90" };

export interface ScreenOut {
  write(s: string): void;
  columns: number;
  rows?: number;
  color: boolean;
  animateIdle?: boolean;
  /** PR and issue references become OSC 8 hyperlinks. */
  links?: boolean;
}

interface Panel {
  header: Header;
  question: { q: Question; more: number } | null;
  input: string;
  /** Cursor position in `input`. Default: the end. */
  cursor?: number;
  partial: string;
  /** The daemon connection is lost and the view retries. Shown on the status line. */
  reconnecting?: boolean;
  updateAvailable?: boolean;
  /** The work queue's "Next: ..." line. Shown under the status line when there is room. */
  queue?: string | null;
  /** The agent's GitHub repo ("owner/name") when kmalu knows it, so a bare "#123" can link. */
  repo?: string | null;
}

/**
 * Hard-wrap the input box text at `width` columns, never inside a grapheme. Returns the rows and the row and
 * column (0-based, in columns) of the UTF-16 index `at`.
 */
export function inputRows(text: string, width: number, at: number): { rows: string[]; row: number; column: number } {
  const rows = [""];
  let used = 0;
  let row = 0;
  let column = 0;
  let index = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (index === at) [row, column] = [rows.length - 1, used];
    index += segment.length;
    if (segment === "\n") {
      rows.push("");
      used = 0;
      continue;
    }
    const cells = Bun.stringWidth(segment);
    if (used + cells > width && used > 0) {
      rows.push("");
      used = 0;
      if (index - segment.length === at) [row, column] = [rows.length - 1, 0];
    }
    rows[rows.length - 1] += segment;
    used += cells;
  }
  if (index <= at) [row, column] = [rows.length - 1, used];
  return { rows, row, column };
}

export function diff(previous: string[], next: string[]): string {
  let changes = "";
  next.forEach((row, i) => {
    if (previous[i] !== row) changes += `${ESC}${i + 1};1H${ESC}2K${row}`;
  });
  return changes;
}

/** Two presses this close (ms) on the same cell make a double (or triple) click. */
const CLICK_MS = 500;

interface Selection {
  anchor: Point;
  focus: Point;
  /** False until the drag leaves the anchor cell: a plain click selects nothing. */
  shown: boolean;
  /** The selection is in the question box under the transcript: its lines are rows of the box, not transcript rows. */
  box?: boolean;
}

export class Screen {
  private panel!: Panel;
  private history: Line[] = [];
  private rows: string[] = [];
  /** How each row of `rows` goes on from the row above it (soft wraps), for copying. */
  private soft: Soft[] = [];
  /** The rows after `rows` in the last frame (a growing table, the streaming answer), and their soft wraps. */
  private tail: string[] = [];
  private tailSoft: Soft[] = [];
  /** The first transcript row on the screen in the last frame. */
  private start = 0;
  private selection: Selection | null = null;
  /** The left button is down on the transcript or on the question box. */
  private dragging = false;
  /**
   * The question box of the last frame. `at`: its first screen row when it is under the transcript. `line`: its
   * first transcript row when it is too tall for that and is the end of the transcript.
   */
  private box: (Box & { at: number | null; line: number | null }) | null = null;
  private lastPress = { at: 0, line: -1, col: -1, count: 0 };
  /** A short message in the row above the status line ("Copied 12 characters"). */
  private note: string | null = null;
  private noteTimer?: ReturnType<typeof setTimeout>;
  private rendered = 0;
  private fenced = false;
  private width = 0;
  private previous: string[] = [];
  private entered = false;
  private invalid = true;
  private paintedWidth = 0;
  private top: number | null = null;
  private seen = 0;
  private page = 1;
  private liveStart = 0;
  private total = 0;
  /** Where the terminal cursor goes: rows up from the last row, and the column (1-based). */
  private caret = { up: 0, column: 1 };
  /** The last cursor position written to the terminal. */
  private placed = "";
  private timer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setInterval>;
  private idleFrame?: number;
  private closed = false;
  private repo: string | null = null;
  synced = false;

  /**
   * Mouse reporting is on by default, so the wheel scrolls one line per step and a drag selects and copies text
   * (see `pointer`). Shift-drag (Option in iTerm) still gives the terminal's own selection. `KMALU_MOUSE=0` turns
   * it off.
   */
  private mouse = process.env.KMALU_MOUSE !== "0";

  constructor(private out: ScreenOut, private banner = "") {}

  print(lines: Line[]) {
    for (const line of lines) this.history.push(line);
  }

  update(panel: Panel) {
    if (this.closed) return;
    this.panel = panel;
    if ((panel.repo ?? null) !== this.repo) {
      // Bare "#123" references now link differently: lay out the transcript again.
      this.repo = panel.repo ?? null;
      this.width = 0;
    }
    if (this.out.animateIdle && panel.header.state === "idle" && !panel.reconnecting) {
      if (!this.idleTimer) {
        this.idleFrame = 0;
        this.idleTimer = setInterval(() => {
          this.idleFrame = (this.idleFrame! + 1) % idleFrames.length;
          this.schedule();
        }, 750);
      }
    } else this.stopIdle();
    if (!this.entered) {
      // Switch buffers before queuing the first frame. A pane may still be
      // initializing its alternate buffer while processing the mode change.
      this.entered = true;
      // `2 q`: a steady (not blinking) block cursor. close() sets the terminal's default back with `0 q`.
      this.out.write(`${ESC}?1049h${ESC}2J${ESC}H${ESC}2 q${ESC}?2026$p${ESC}?2004h${this.mouse ? `${ESC}?1000h${ESC}?1002h${ESC}?1006h` : ""}`);
    }
    this.schedule();
  }

  private stopIdle() {
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    this.idleFrame = undefined;
  }

  repaint() {
    this.invalid = true;
    this.schedule();
  }

  private schedule() {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.draw();
    }, 33);
  }

  scroll(direction: number, wheel = false) {
    if (direction === 0) this.top = null;
    else {
      this.frame();
      const bottom = this.liveStart;
      const next = (this.top ?? bottom) + direction * (wheel ? 1 : Math.max(1, this.page - 1));
      if (this.top === null) this.seen = this.total;
      this.top = next >= bottom || !bottom ? null : Math.max(0, next);
    }
    this.schedule();
  }

  private get links(): Links {
    return this.out.links ? { repo: this.repo } : null;
  }

  // Cache completed lines at the current width. Only the unfinished line changes per token.
  private reflow(w: number) {
    const { color } = this.out;
    const links = this.links;
    if (w !== this.width) {
      this.width = w;
      this.rows = this.banner ? this.banner.trimEnd().split("\n").filter(l => Bun.stringWidth(l) <= w) : [];
      this.soft = this.rows.map(() => null);
      this.rendered = 0;
      this.fenced = false;
      // The rows are laid out again, so a selection no longer points at the same text.
      this.selection = null;
      this.dragging = false;
    }
    while (this.rendered < this.history.length) {
      const { text, style } = this.history[this.rendered]!;
      if (style === "text" && !this.fenced) {
        const t = this.tableAt(this.rendered);
        // A table that runs to the end may get more rows: frame() draws it fresh until it ends.
        if (t === "open") break;
        if (t) {
          const rows = table(this.history.slice(this.rendered, t).map(l => l.text), w, color, links);
          this.rows.push(...rows);
          this.soft.push(...rows.map(() => null));
          this.rendered = t;
          continue;
        }
      }
      this.rendered++;
      if (style === "text") {
        const block = markdown(text, w, color, this.fenced, links);
        this.rows.push(...block.rows);
        this.soft.push(...block.soft);
        this.fenced = block.fenced;
      } else {
        this.fenced = false;
        const soft: Soft[] = [];
        const lines = style === "tool" ? [clip(clean(text).replaceAll("\n", " "), w)] : wrap(text, w, links, soft);
        for (const line of lines) this.rows.push(paint(line, styles[style], color));
        this.soft.push(...(style === "tool" ? [null] : soft));
      }
    }
  }

  /** Where the table that starts at history line `i` ends, "open" if it may still grow, or null for no table. */
  private tableAt(i: number): number | "open" | null {
    const h = this.history;
    const text = (k: number) => (h[k]?.style === "text" ? h[k]!.text : undefined);
    const head = text(i);
    if (head === undefined || !isTableRow(head) || isTableSeparator(head)) return null;
    if (i + 1 === h.length) return "open";
    const sep = text(i + 1);
    if (sep === undefined || !isTableSeparator(sep)) return null;
    let end = i + 2;
    while (end < h.length && text(end) !== undefined && isTableRow(text(end)!)) end++;
    return end === h.length ? "open" : end;
  }

  /** History lines the cache held back (a table still growing), drawn for this frame only. */
  private pending(w: number): { rows: string[]; soft: Soft[] } {
    const lines = this.history.slice(this.rendered).map(l => l.text);
    if (lines.length > 1 && isTableSeparator(lines[1]!)) {
      const rows = table(lines, w, this.out.color, this.links);
      return { rows, soft: rows.map(() => null) };
    }
    const blocks = lines.map(l => markdown(l, w, this.out.color, false, this.links));
    return { rows: blocks.flatMap(b => b.rows), soft: blocks.flatMap(b => b.soft) };
  }

  frame(): string[] {
    const { header, question, partial, input, reconnecting } = this.panel;
    const { color } = this.out;
    const w = Math.max(1, this.out.columns || 80);
    const h = Math.max(1, this.out.rows || 24);
    const unread = Math.max(0, this.total - this.seen);
    const resized = w !== this.width;
    this.reflow(w);
    const held = this.pending(w);
    const streaming = partial ? markdown(partial, w, color, this.fenced, this.links) : { rows: [], soft: [] };
    const tail = [...held.rows, ...streaming.rows];
    const tailSoft = [...held.soft, ...streaming.soft];
    this.total = this.rows.length + tail.length;
    const count = question ? question.more + 1 : 0;
    const title = headerLine(header, w, count, reconnecting, this.idleFrame, this.panel.updateAvailable);
    const prompt = question ? (question.q.approval ? "y/n> " : "answer> ") : "you> ";
    const inputWidth = Math.max(1, w - 1);
    const lead = prompt.length <= inputWidth ? prompt : ">";
    const typed = inputRows(lead + clean(input), inputWidth, lead.length + clean(input.slice(0, this.panel.cursor ?? input.length)).length);
    // Show the last rows of a long input, or the rows around the cursor when it is further up.
    const shown = Math.min(typed.rows.length, Math.max(1, Math.floor(h / 3)));
    const first = Math.min(typed.rows.length - shown, Math.max(0, typed.row - shown + 1));
    const bottom = typed.rows.slice(first, first + shown);
    this.caret = { up: first + shown - 1 - typed.row, column: Math.min(w, typed.column + 1) };
    // Keep at least one scrollable row when the pane contains a question or transcript.
    const showHeader = h > bottom.length + (question || this.total ? 1 : 0);
    const room = h - bottom.length - Number(showHeader);
    const asked = question ? questionRows(question.q, w, question.more) : null;
    const box = asked ? [...asked.rows] : [];
    // A selection in the box points at its rows: it goes when they change.
    if (this.selection?.box && asked?.rows.join("\n") !== this.box?.rows.join("\n")) {
      this.selection = null;
      this.dragging = false;
    }
    this.box = null;
    let boxEnd = 0;
    // Reserve two history rows and space for the scroll notice before adding any padding.
    const spare = room - box.length - 3;
    if (showHeader) {
      const status = paint(title, "0;94;49", color);
      const queue = this.panel.queue ? paint(clip(clean(this.panel.queue), w), "2", color) : null;
      const note = this.note ? paint(clip(this.note, w), "32", color) : "";
      if (queue && spare >= 3) bottom.unshift(note, status, queue, "");
      else if (spare >= 2) bottom.unshift(note, status, "");
      else bottom.unshift(status);
    }
    if (question && spare < 0) {
      // Keep oversized questions readable in scrollback.
      const hint = clip(w < 39 ? "↑ Page Up for question" : "↑ Full question above · Page Up to read", w);
      // With only one row left the hint itself must scroll away to reveal the question.
      if (room === 1) box.push(hint);
      else if (room >= 2) bottom.unshift(hint);
      this.box = { ...asked!, at: null, line: this.total };
      tail.push(...box);
      tailSoft.push(...box.map((_, i) => asked!.soft[i] ?? null));
      this.total += box.length;
      if (this.selection?.box) this.selection = null;
    } else {
      bottom.unshift(...box);
      // Rows from the end of the screen: the rows that go above the box later do not move it.
      boxEnd = bottom.length;
    }
    this.page = h - bottom.length;
    this.liveStart = Math.max(0, this.total - this.page);
    if (!this.liveStart || !this.page) this.top = null;
    if (this.top !== null) {
      if (resized) this.seen = this.total - unread;
      this.top = Math.min(this.top, this.liveStart - 1);
      const n = Math.max(0, this.total - this.seen);
      if (this.page > 1) {
        this.page--;
        bottom.unshift(paint(clip(`Scrolled back · ${n} new line${n === 1 ? "" : "s"} below · Ctrl-End to resume`, w), "33", color));
      }
    }
    const start = this.top ?? this.liveStart;
    if (asked && boxEnd) this.box = { ...asked, at: h - boxEnd, line: null };
    this.start = start;
    this.tail = tail;
    this.tailSoft = tailSoft;
    const body = this.rows.slice(start, start + this.page);
    body.push(...tail.slice(Math.max(0, start - this.rows.length), Math.max(0, start + this.page - this.rows.length)));
    if (this.selection?.shown) {
      const [first, last] = ordered(this.selection.anchor, this.selection.focus);
      body.forEach((row, i) => {
        const line = start + i;
        if (line < first.line || line > last.line) return;
        const from = line === first.line ? first.col : 0;
        const to = line === last.line ? last.col : Infinity;
        const b = this.boxLine(line);
        // In the question box only the text is shown as selected, not the frame.
        if (!b) body[i] = highlight(row, from, to);
        else if (b.text.trim()) body[i] = highlight(row, Math.max(from, b.left), Math.min(to, b.right));
      });
    }
    if (this.selection?.shown && this.selection.box && this.box?.at != null) {
      const b = this.box;
      const [first, last] = ordered(this.selection.anchor, this.selection.focus);
      const offset = bottom.length - boxEnd;
      for (let i = first.line; i <= last.line && i < b.rows.length; i++) {
        if (!b.text[i]?.trim()) continue;
        bottom[offset + i] = highlight(bottom[offset + i]!, Math.max(i === first.line ? first.col : 0, b.left), Math.min(i === last.line ? last.col : Infinity, b.right));
      }
    }
    while (body.length < this.page) body.push("");
    return [...body, ...bottom];
  }

  /** The question box row that the transcript row `line` is (a box too tall to stay under the transcript), or null. */
  private boxLine(line: number): { text: string; soft: Soft; left: number; right: number } | null {
    const b = this.box;
    if (!b || b.line === null || line < b.line || line >= b.line + b.rows.length) return null;
    return { text: b.text[line - b.line] ?? "", soft: b.soft[line - b.line] ?? null, left: b.left, right: b.right };
  }

  /** The transcript row `line` of the last frame, or "" past its end. A question box row comes without its frame. */
  private row(line: number): string {
    const b = this.boxLine(line);
    if (b) return b.text;
    return line < this.rows.length ? this.rows[line] ?? "" : this.tail[line - this.rows.length] ?? "";
  }

  private softAt(line: number): Soft {
    const b = this.boxLine(line);
    if (b) return b.soft;
    return line < this.rows.length ? this.soft[line] ?? null : this.tailSoft[line - this.rows.length] ?? null;
  }

  /** Clear the selection (a key press does). */
  unselect() {
    if (!this.selection && !this.dragging) return;
    this.selection = null;
    this.dragging = false;
    this.schedule();
  }

  /** The selected text, as it is copied. Empty with no selection. */
  selected(): string {
    const s = this.selection;
    if (!s?.shown) return "";
    const b = this.box;
    if (s.box) return b ? selectedText(s.anchor, s.focus, l => b.text[l] ?? "", l => b.soft[l] ?? null, () => b.left) : "";
    return selectedText(s.anchor, s.focus, l => this.row(l), l => this.softAt(l), l => this.boxLine(l)?.left ?? 0);
  }

  /**
   * A left button event at the 1-based column `x` and row `y`. A press on the transcript starts a selection there
   * (a double click takes the word, a triple click the whole line), a drag extends it, and the release copies it
   * with OSC 52. The selection points at transcript rows, not screen rows, so it stays on its text when the view
   * scrolls. A drag below the transcript scrolls down one line per event; a drag up onto its first row scrolls up.
   * A press on the question box under the transcript starts a selection in the box: it stays in the box, and the
   * copy has the text without the frame.
   */
  pointer(type: MouseType, x: number, y: number) {
    if (!this.mouse || this.closed || !this.panel) return;
    this.frame();
    const col = Math.min(Math.max(0, x - 1), this.width - 1);
    const row = y - 1;
    if (type === "press") {
      this.selection = null;
      this.dragging = false;
      const b = this.box;
      const box = b?.at != null && row >= b.at && row < b.at + b.rows.length ? b : null;
      if (row < 0 || (row >= this.page && !box)) {
        this.schedule();
        return;
      }
      const at = { line: box ? this.inBox(box, row) : this.start + row, col };
      const text = (line: number) => (box ? box.text[line] ?? "" : this.row(line));
      const soft = (line: number) => (box ? box.soft[line] ?? null : this.softAt(line));
      const now = Date.now();
      const last = this.lastPress;
      // Box rows and transcript rows count apart, so the keys of box rows are below zero.
      const key = box ? -1 - at.line : at.line;
      const again = now - last.at <= CLICK_MS && last.line === key && Math.abs(last.col - col) <= 1;
      const count = again ? (last.count % 3) + 1 : 1;
      this.lastPress = { at: now, line: key, col, count };
      this.dragging = true;
      this.selection = { anchor: at, focus: at, shown: false, box: !!box };
      if (count === 2) {
        const word = wordAt(text(at.line), col);
        if (word) this.selection = { anchor: { line: at.line, col: word[0] }, focus: { line: at.line, col: word[1] }, shown: true, box: !!box };
      } else if (count === 3) {
        // The whole line, with the rows it wraps onto.
        let first = at.line;
        let end = at.line;
        while (first > 0 && soft(first)) first--;
        while (end + 1 < (box ? box.rows.length : this.total) && soft(end + 1)) end++;
        this.selection = { anchor: { line: first, col: 0 }, focus: { line: end, col: Infinity }, shown: true, box: !!box };
      }
    } else if (type === "drag") {
      const s = this.selection;
      if (!s || !this.dragging) return;
      if (s.box) {
        const b = this.box;
        if (b?.at == null) return;
        s.focus = { line: this.inBox(b, row), col };
        if (s.focus.line !== s.anchor.line || s.focus.col !== s.anchor.col) s.shown = true;
        this.schedule();
        return;
      }
      let r = row;
      if (row >= this.page) {
        this.scroll(1, true);
        this.frame();
        r = this.page - 1;
      } else if (row <= 0 && s.anchor.line > this.start) {
        // Only a drag that comes up from below scrolls, so a selection on the first row itself stays put.
        this.scroll(-1, true);
        this.frame();
        r = 0;
      }
      r = Math.min(Math.max(0, r), this.page - 1);
      s.focus = { line: this.start + r, col };
      if (s.focus.line !== s.anchor.line || s.focus.col !== s.anchor.col) s.shown = true;
    } else {
      if (!this.dragging) return;
      this.dragging = false;
      const text = this.selected();
      if (!text) this.selection = null;
      else {
        this.out.write(osc52(text));
        const n = characters(text);
        this.flash(`Copied ${n} character${n === 1 ? "" : "s"}`);
      }
    }
    this.schedule();
  }

  /** The row of the question box at the screen row `row`, kept on the rows with text (not on the frame rows). */
  private inBox(b: Box & { at: number | null }, row: number): number {
    const frame = b.left ? 1 : 0;
    return Math.min(Math.max(frame, row - (b.at ?? 0)), Math.max(frame, b.rows.length - 1 - frame));
  }

  /** Show `text` above the status line for two seconds. */
  private flash(text: string) {
    clearTimeout(this.noteTimer);
    this.note = text;
    this.noteTimer = setTimeout(() => {
      this.note = null;
      this.schedule();
    }, 2000);
  }

  private draw() {
    const rows = this.frame();
    const reset = this.invalid || this.paintedWidth !== this.width || rows.length !== this.previous.length;
    const changes = reset ? `${ESC}2J${ESC}H` + diff([], rows) : diff(this.previous, rows);
    const cursor = `${ESC}${Math.max(1, rows.length - this.caret.up)};${this.caret.column}H`;
    // A cursor move changes no row, but the terminal cursor must still go there.
    if (!changes && cursor === this.placed) return;
    this.placed = cursor;
    const frame = `${ESC}?25l${changes}${cursor}${ESC}?25h`;
    this.out.write(this.synced ? `${ESC}?2026h${frame}${ESC}?2026l` : frame);
    this.previous = rows;
    this.paintedWidth = this.width;
    this.invalid = false;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.noteTimer);
    this.stopIdle();
    if (this.entered) this.out.write(`${ESC}?2004l${this.mouse ? `${ESC}?1006l${ESC}?1002l${ESC}?1000l` : ""}${ESC}0m${ESC}0 q${ESC}?25h${ESC}?1049l`);
  }
}
