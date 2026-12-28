export type InputAction =
  /** `id` names a new input; with `replace`, the input `id` was queued and gets the new text. */
  | { kind: "submit"; text: string; id?: string; replace?: boolean }
  | { kind: "interrupt" | "quit" | "sync" | "edit" }
  | { kind: "scroll"; direction: number; wheel?: boolean }
  /** The left mouse button: pressed, moved while held, or let go. `x` and `y` are the 1-based column and row. */
  | { kind: "mouse"; type: MouseType; x: number; y: number }
  | { kind: "pick"; index: number };

export type MouseType = "press" | "drag" | "release";

/**
 * An SGR mouse report ("[<b;x;yM", or "m" for a release) of the left button with no modifier. Other buttons and
 * modifier keys give null. Bit 32 of `b` marks motion; with ?1002h the terminal reports motion only while a button
 * is held, so "[<32;x;yM" is a left drag.
 */
export function mouseEvent(key: string): { type: MouseType; x: number; y: number } | null {
  const m = /^\[<(\d+);(\d+);(\d+)([Mm])$/.exec(key);
  if (!m) return null;
  const [b, x, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // Some terminals report a release as button 3 ("no button").
  const type = m[4] === "m" ? (b === 0 || b === 3 ? "release" : null) : b === 0 ? "press" : b === 32 ? "drag" : null;
  return type && { type, x, y };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Grapheme boundaries of `text`, from 0 to its length. */
function bounds(text: string): number[] {
  const out = [...graphemes.segment(text)].map((s) => s.index);
  out.push(text.length);
  return out;
}

interface Entry {
  text: string;
  id: string;
}

let ids = 0;
const newId = () => `in-${process.pid}-${Date.now().toString(36)}-${++ids}`;

export class LineEditor {
  text = "";
  /** Cursor position in `text` (a UTF-16 index on a grapheme boundary). */
  cursor = 0;
  options = 0;
  approval = false;
  /** True when the input with this id still waits in the agent's queue. Set by the view. */
  isQueued: (id: string) => boolean = () => false;
  private history: Entry[] = [];
  /** The history entry shown; `history.length` is the draft. */
  private index = 0;
  private draft = "";
  private pending = "";
  private pasting = false;

  private paste(text: string, out: InputAction[]) {
    const clean = text.replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
    if (clean) this.insert(clean, out);
  }

  feed(chunk: string): InputAction[] {
    const out: InputAction[] = [];
    const data = this.pending + chunk;
    this.pending = "";
    // Plain multiline chunks from terminals without bracketed paste also stay in the editor.
    if (!this.pasting && !data.includes("\x1b") && /[\r\n][^\r\n]/.test(data)) {
      this.paste(data, out);
      return out;
    }
    for (let i = 0; i < data.length; i++) {
      if (this.pasting) {
        const end = "\x1b[201~";
        const at = data.indexOf(end, i);
        if (at < 0) {
          this.pending = data.slice(i);
          break;
        }
        this.paste(data.slice(i, at), out);
        this.pasting = false;
        i = at + end.length - 1;
        continue;
      }
      let key = data[i]!;
      if (key === "\x1b") {
        const rest = data.slice(i);
        // Alt-b / Alt-f (word left / right). A bare Escape must not swallow a following control key.
        if (rest[1] === "b" || rest[1] === "f") {
          this.move(rest[1] === "b" ? this.wordLeft() : this.wordRight(), out);
          i++;
          continue;
        }
        if (rest.length > 1 && !"[O\r\n".includes(rest[1]!)) continue;
        const seq = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|[\r\n])/s.exec(rest);
        if (!seq) {
          this.pending = rest.length < 64 ? rest : "";
          break;
        }
        key = seq[0].slice(1);
        i += key.length;
        if (key === "[200~") this.pasting = true;
        else if (key === "[?2026;2$y") out.push({ kind: "sync" });
        else if (key === "[5~" || key === "[6~") out.push({ kind: "scroll", direction: key === "[5~" ? -1 : 1 });
        else if (/^\[<6[45];\d+;\d+M$/.test(key)) out.push({ kind: "scroll", direction: key.startsWith("[<64") ? -1 : 1, wheel: true });
        else if (key.startsWith("[<")) {
          const mouse = mouseEvent(key);
          if (mouse) out.push({ kind: "mouse", ...mouse });
        }
        // Ctrl-End: back to the newest output. End only moves the cursor.
        else if (["[1;5F", "[4;5~", "[8;5~", "[8^"].includes(key)) out.push({ kind: "scroll", direction: 0 });
        else if (["[F", "OF", "[4~", "[8~"].includes(key)) this.move(this.lineEnd(), out);
        else if (["[H", "OH", "[1~", "[7~"].includes(key)) this.move(this.lineStart(), out);
        else if (key === "[D" || key === "OD") this.move(this.step(-1), out);
        else if (key === "[C" || key === "OC") this.move(this.step(1), out);
        else if (/^\[1;[35]D$/.test(key)) this.move(this.wordLeft(), out);
        else if (/^\[1;[35]C$/.test(key)) this.move(this.wordRight(), out);
        else if (key === "[3~") this.cut(this.cursor, this.step(1), out);
        else if (["\r", "\n", "[13;2u", "[13;3u", "[27;2;13~", "[27;3;13~"].includes(key)) this.insert("\n", out);
        else if (["[A", "OA"].includes(key)) this.vertical(-1, out);
        else if (["[B", "OB"].includes(key)) this.vertical(1, out);
        continue;
      }
      if (key === "\x03") out.push({ kind: "interrupt" });
      else if (key === "\x04") {
        out.push({ kind: "quit" });
        break;
      } else if (key === "\r" || key === "\n") out.push(this.submit());
      else if (data.length === 1 && !this.text && this.approval && /[yYnN]/.test(key)) {
        out.push({ kind: "submit", text: key.toLowerCase() === "y" ? "yes" : "no" });
      } else if (data.length === 1 && !this.text && key >= "1" && key <= String(Math.min(this.options, 9))) {
        out.push({ kind: "pick", index: Number(key) - 1 });
      } else if (key === "\x7f" || key === "\b") this.cut(this.step(-1), this.cursor, out);
      else if (key === "\x01") this.move(this.lineStart(), out);
      else if (key === "\x05") this.move(this.lineEnd(), out);
      else if (key === "\x02") this.move(this.step(-1), out);
      else if (key === "\x06") this.move(this.step(1), out);
      else if (key === "\x15") this.cut(0, this.text.length, out);
      else if (key === "\x0b") this.cut(this.cursor, this.lineEnd(), out);
      else if (key === "\x17") this.cut(this.wordLeft(), this.cursor, out);
      else if (key >= " ") this.insert(key, out);
    }
    return out;
  }

  private submit(): InputAction {
    const text = this.text.trim();
    const shown = this.history[this.index];
    this.text = "";
    this.cursor = 0;
    this.draft = "";
    let action: InputAction = { kind: "edit" };
    if (text && shown && this.isQueued(shown.id)) {
      // A recalled input that still waits: change it in the queue.
      shown.text = text;
      action = { kind: "submit", text, id: shown.id, replace: true };
    } else if (text) {
      const entry = { text, id: newId() };
      this.history.push(entry);
      action = { kind: "submit", text, id: entry.id };
    }
    this.index = this.history.length;
    return action;
  }

  private insert(s: string, out: InputAction[]) {
    this.text = this.text.slice(0, this.cursor) + s + this.text.slice(this.cursor);
    this.cursor += s.length;
    out.push({ kind: "edit" });
  }

  private cut(from: number, to: number, out: InputAction[]) {
    if (from >= to) return;
    this.text = this.text.slice(0, from) + this.text.slice(to);
    this.cursor = from;
    out.push({ kind: "edit" });
  }

  private move(to: number, out: InputAction[]) {
    this.cursor = to;
    out.push({ kind: "edit" });
  }

  /** The grapheme boundary `n` steps (-1 or 1) from the cursor. */
  private step(n: number): number {
    const b = bounds(this.text);
    const at = b.findIndex((x) => x >= this.cursor);
    return b[Math.min(b.length - 1, Math.max(0, at + n))]!;
  }

  private lineStart(at = this.cursor): number {
    return this.text.lastIndexOf("\n", at - 1) + 1;
  }

  private lineEnd(at = this.cursor): number {
    const n = this.text.indexOf("\n", at);
    return n < 0 ? this.text.length : n;
  }

  private wordLeft(): number {
    let i = this.cursor;
    while (i > 0 && /\s/.test(this.text[i - 1]!)) i--;
    while (i > 0 && !/\s/.test(this.text[i - 1]!)) i--;
    return i;
  }

  private wordRight(): number {
    let i = this.cursor;
    while (i < this.text.length && /\s/.test(this.text[i]!)) i++;
    while (i < this.text.length && !/\s/.test(this.text[i]!)) i++;
    return i;
  }

  /** Up / Down: to the line above or below; from the first or last line, through the history. */
  private vertical(dir: -1 | 1, out: InputAction[]) {
    const start = this.lineStart();
    const target = dir < 0 ? (start ? this.lineStart(start - 1) : -1) : this.lineEnd() < this.text.length ? this.lineEnd() + 1 : -1;
    if (target >= 0) {
      // Same column (in UTF-16 units, clamped to the target line), like most editors.
      const column = this.cursor - start;
      this.cursor = Math.min(target + column, this.lineEnd(target));
      out.push({ kind: "edit" });
      return;
    }
    const next = this.index + dir;
    if (next < 0 || next > this.history.length) return;
    if (this.index === this.history.length) this.draft = this.text;
    this.index = next;
    this.text = next === this.history.length ? this.draft : this.history[next]!.text;
    this.cursor = this.text.length;
    out.push({ kind: "edit" });
  }
}
