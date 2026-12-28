import type { Header, Line, Question } from "./model";
import { clean, clip, isTableRow, isTableSeparator, markdown, paint, table, wrap, type Links } from "./markdown";
import { headerLine, idleFrames, questionBox } from "./render";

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

export class Screen {
  private panel!: Panel;
  private history: Line[] = [];
  private rows: string[] = [];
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
   * Mouse reporting is on by default, so the wheel scrolls one line per step. While it is on, the terminal sends
   * clicks to kmalu: hold Shift (Option in iTerm) to select text. `KMALU_MOUSE=0` turns it off.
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
      this.out.write(`${ESC}?1049h${ESC}2J${ESC}H${ESC}2 q${ESC}?2026$p${ESC}?2004h${this.mouse ? `${ESC}?1000h${ESC}?1006h` : ""}`);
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
      this.rendered = 0;
      this.fenced = false;
    }
    while (this.rendered < this.history.length) {
      const { text, style } = this.history[this.rendered]!;
      if (style === "text" && !this.fenced) {
        const t = this.tableAt(this.rendered);
        // A table that runs to the end may get more rows: frame() draws it fresh until it ends.
        if (t === "open") break;
        if (t) {
          this.rows.push(...table(this.history.slice(this.rendered, t).map(l => l.text), w, color, links));
          this.rendered = t;
          continue;
        }
      }
      this.rendered++;
      if (style === "text") {
        const block = markdown(text, w, color, this.fenced, links);
        this.rows.push(...block.rows);
        this.fenced = block.fenced;
      } else {
        this.fenced = false;
        const lines = style === "tool" ? [clip(clean(text).replaceAll("\n", " "), w)] : wrap(text, w, links);
        for (const line of lines) this.rows.push(paint(line, styles[style], color));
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
  private pending(w: number): string[] {
    const lines = this.history.slice(this.rendered).map(l => l.text);
    if (!lines.length) return [];
    if (lines.length > 1 && isTableSeparator(lines[1]!)) return table(lines, w, this.out.color, this.links);
    return lines.flatMap(l => markdown(l, w, this.out.color, false, this.links).rows);
  }

  frame(): string[] {
    const { header, question, partial, input, reconnecting } = this.panel;
    const { color } = this.out;
    const w = Math.max(1, this.out.columns || 80);
    const h = Math.max(1, this.out.rows || 24);
    const unread = Math.max(0, this.total - this.seen);
    const resized = w !== this.width;
    this.reflow(w);
    const tail = [...this.pending(w), ...(partial ? markdown(partial, w, color, this.fenced, this.links).rows : [])];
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
    const box = question ? questionBox(question.q, w, question.more) : [];
    // Reserve two history rows and space for the scroll notice before adding any padding.
    const spare = room - box.length - 3;
    if (showHeader) {
      const status = paint(title, "0;94;49", color);
      const queue = this.panel.queue ? paint(clip(clean(this.panel.queue), w), "2", color) : null;
      if (queue && spare >= 3) bottom.unshift("", status, queue, "");
      else if (spare >= 2) bottom.unshift("", status, "");
      else bottom.unshift(status);
    }
    if (question && spare < 0) {
      // Keep oversized questions readable in scrollback.
      const hint = clip(w < 39 ? "↑ Page Up for question" : "↑ Full question above · Page Up to read", w);
      // With only one row left the hint itself must scroll away to reveal the question.
      if (room === 1) box.push(hint);
      else if (room >= 2) bottom.unshift(hint);
      tail.push(...box);
      this.total += box.length;
    } else bottom.unshift(...box);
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
    const body = this.rows.slice(start, start + this.page);
    body.push(...tail.slice(Math.max(0, start - this.rows.length), Math.max(0, start + this.page - this.rows.length)));
    while (body.length < this.page) body.push("");
    return [...body, ...bottom];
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
    this.stopIdle();
    if (this.entered) this.out.write(`${ESC}?2004l${this.mouse ? `${ESC}?1006l${ESC}?1000l` : ""}${ESC}0m${ESC}0 q${ESC}?25h${ESC}?1049l`);
  }
}
