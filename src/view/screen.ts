import type { Header, Line, Question } from "./model";
import { clean, clip, markdown, paint, wrap } from "./markdown";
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
}

interface Panel {
  header: Header;
  question: { q: Question; more: number } | null;
  input: string;
  partial: string;
  /** The daemon connection is lost and the view retries. Shown on the status line. */
  reconnecting?: boolean;
  updateAvailable?: boolean;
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
  private timer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setInterval>;
  private idleFrame?: number;
  private closed = false;
  synced = false;

  /**
   * Mouse reporting (wheel scrolling) is off by default: while it is on, the terminal sends clicks to kmalu and the
   * user cannot select or copy text. `KMALU_MOUSE=1` turns it on.
   */
  private mouse = process.env.KMALU_MOUSE === "1";

  constructor(private out: ScreenOut, private banner = "") {}

  print(lines: Line[]) {
    for (const line of lines) this.history.push(line);
  }

  update(panel: Panel) {
    if (this.closed) return;
    this.panel = panel;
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
      this.out.write(`${ESC}?1049h${ESC}2J${ESC}H${ESC}?2026$p${this.mouse ? `${ESC}?1000h${ESC}?1006h` : ""}`);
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
      const next = (this.top ?? bottom) + direction * (wheel ? 3 : Math.max(1, this.page - 1));
      if (this.top === null) this.seen = this.total;
      this.top = next >= bottom || !bottom ? null : Math.max(0, next);
    }
    this.schedule();
  }

  // Cache completed lines at the current width. Only the unfinished line changes per token.
  private reflow(w: number) {
    const { color } = this.out;
    if (w !== this.width) {
      this.width = w;
      this.rows = this.banner ? this.banner.trimEnd().split("\n").filter(l => Bun.stringWidth(l) <= w) : [];
      this.rendered = 0;
      this.fenced = false;
    }
    while (this.rendered < this.history.length) {
      const { text, style } = this.history[this.rendered++]!;
      if (style === "text") {
        const block = markdown(text, w, color, this.fenced);
        this.rows.push(...block.rows);
        this.fenced = block.fenced;
      } else {
        this.fenced = false;
        const lines = style === "tool" ? [clip(clean(text).replaceAll("\n", " "), w)] : wrap(text, w);
        for (const line of lines) this.rows.push(paint(line, styles[style], color));
      }
    }
  }

  frame(): string[] {
    const { header, question, partial, input, reconnecting } = this.panel;
    const { color } = this.out;
    const w = Math.max(1, this.out.columns || 80);
    const h = Math.max(1, this.out.rows || 24);
    const unread = Math.max(0, this.total - this.seen);
    const resized = w !== this.width;
    this.reflow(w);
    const tail = partial ? markdown(partial, w, color, this.fenced).rows : [];
    this.total = this.rows.length + tail.length;
    const count = question ? question.more + 1 : 0;
    const title = headerLine(header, w, count, reconnecting, this.idleFrame, this.panel.updateAvailable);
    const prompt = question ? (question.q.approval ? "y/n> " : "answer> ") : "you> ";
    const inputWidth = Math.max(1, w - 1);
    const bottom = Bun.wrapAnsi((prompt.length <= inputWidth ? prompt : ">") + clean(input), inputWidth,
      { hard: true, trim: false, wordWrap: false })
      .split("\n").slice(-Math.max(1, Math.floor(h / 3))).map(line => clip(line, inputWidth));
    // Keep at least one scrollable row when the pane contains a question or transcript.
    const showHeader = h > bottom.length + (question || this.total ? 1 : 0);
    const room = h - bottom.length - Number(showHeader);
    const box = question ? questionBox(question.q, w, question.more) : [];
    // Reserve two history rows and space for the scroll notice before adding any padding.
    const spare = room - box.length - 3;
    if (showHeader) {
      const status = paint(title, "0;94;49", color);
      if (spare >= 2) bottom.unshift("", status, "");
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
        bottom.unshift(paint(clip(`Scrolled back · ${n} new line${n === 1 ? "" : "s"} below · End to resume`, w), "33", color));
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
    if (!changes) return;
    const cursor = `${ESC}${rows.length};${Math.min(this.width, Bun.stringWidth(rows.at(-1)!) + 1)}H`;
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
    if (this.entered) this.out.write(`${this.mouse ? `${ESC}?1006l${ESC}?1000l` : ""}${ESC}0m${ESC}?25h${ESC}?1049l`);
  }
}
