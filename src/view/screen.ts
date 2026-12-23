// The terminal screen: scrollback lines printed as plain text, plus a 2-line footer (header, prompt) that is redrawn
// at the bottom. Plain ANSI, no TUI framework: the footer needs only "erase line" and "move up".
import { type Line, type Question } from "./model";
import { headerLine, plainLines, questionBox } from "./render";
import type { Header } from "./model";

const ESC = "\x1b[";
const STYLE: Record<Line["style"], string> = {
  text: "",
  tool: `${ESC}2m`,
  notice: `${ESC}33m`,
  error: `${ESC}31m`,
  user: `${ESC}36m`,
  dim: `${ESC}2m`,
};

export interface ScreenOut {
  write(s: string): void;
  columns: number;
  color: boolean;
}

export class Screen {
  private footerRows = 0;
  private header: Header | null = null;
  private question: { q: Question; more: number } | null = null;
  private input = "";
  private partial = "";

  constructor(private out: ScreenOut) {}

  get width(): number {
    return Math.max(this.out.columns || 80, 20);
  }

  /** Print finished lines into the scrollback, above the footer. */
  print(lines: Line[]): void {
    if (!lines.length) return;
    this.erase();
    for (const l of plainLines(lines, this.width)) {
      const st = this.out.color ? STYLE[l.style] : "";
      this.out.write(st ? `${st}${l.text}${ESC}0m\n` : `${l.text}\n`);
    }
    this.draw();
  }

  update(p: { header?: Header; question?: { q: Question; more: number } | null; input?: string; partial?: string }): void {
    if (p.header) this.header = p.header;
    if (p.question !== undefined) this.question = p.question;
    if (p.input !== undefined) this.input = p.input;
    if (p.partial !== undefined) this.partial = p.partial;
    this.erase();
    this.draw();
  }

  /** Leave the terminal clean: drop the footer and put the cursor on a fresh line. */
  close(): void {
    this.erase();
    this.footerRows = 0;
  }

  private erase(): void {
    if (this.footerRows === 0) return;
    // The cursor sits on the last footer row. Go to the first, then clear to the end of the screen.
    this.out.write(`\r${this.footerRows > 1 ? `${ESC}${this.footerRows - 1}A` : ""}${ESC}J`);
    this.footerRows = 0;
  }

  private draw(): void {
    const w = this.width;
    const rows: string[] = [];
    if (this.partial) rows.push(...plainLines([{ text: this.partial, style: "text" }], w).map((l) => l.text));
    if (this.question) rows.push(...questionBox(this.question.q, w, this.question.more));
    if (this.header) {
      const h = headerLine(this.header, w);
      rows.push(this.out.color ? `${ESC}7m${h.padEnd(w)}${ESC}0m` : h);
    }
    const prompt = this.question ? (this.question.q.approval ? "y/n> " : "answer> ") : "you> ";
    const room = w - prompt.length - 1;
    const shown = [...this.input].slice(-room).join("");
    rows.push(prompt + shown);
    this.out.write(rows.join("\n"));
    this.footerRows = rows.length;
  }
}
