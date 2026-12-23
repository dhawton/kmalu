// Key handling for the prompt line. Pure: feed it text from stdin, get actions back.
export type InputAction =
  | { kind: "submit"; text: string }
  | { kind: "interrupt" }
  | { kind: "quit" }
  | { kind: "pick"; index: number }
  | { kind: "edit" };

export class LineEditor {
  text = "";
  /** When set, a digit on an empty line picks that option (1-based, max 9). */
  options = 0;
  /** yes/no mode: y or n on an empty line answers. */
  approval = false;

  /** Handle a chunk read from stdin. A chunk may hold several keys (paste). */
  feed(chunk: string): InputAction[] {
    const out: InputAction[] = [];
    const chars = [...chunk];
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i]!;
      if (c === "\x1b") {
        // Skip escape sequences (arrows etc.): ESC [ ... final byte.
        if (chars[i + 1] === "[" || chars[i + 1] === "O") {
          i += 2;
          while (i < chars.length && !/[@-~]/.test(chars[i]!)) i++;
        }
        continue;
      }
      if (c === "\x03") out.push({ kind: "interrupt" });
      else if (c === "\x04") {
        if (!this.text) out.push({ kind: "quit" });
      } else if (c === "\r" || c === "\n") {
        const t = this.text.trim();
        this.text = "";
        if (t) out.push({ kind: "submit", text: t });
        else out.push({ kind: "edit" });
      } else if (c === "\x7f" || c === "\b") {
        this.text = [...this.text].slice(0, -1).join("");
        out.push({ kind: "edit" });
      } else if (c === "\x15") {
        this.text = "";
        out.push({ kind: "edit" });
      } else if (c < " ") {
        // other control keys: ignore
      } else if (!this.text && this.approval && /[yYnN]/.test(c)) {
        out.push({ kind: "submit", text: c.toLowerCase() === "y" ? "yes" : "no" });
      } else if (!this.text && this.options > 0 && c >= "1" && c <= String(Math.min(this.options, 9))) {
        out.push({ kind: "pick", index: Number(c) - 1 });
      } else {
        this.text += c;
        out.push({ kind: "edit" });
      }
    }
    return out;
  }
}
