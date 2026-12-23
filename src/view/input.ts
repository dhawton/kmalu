export type InputAction =
  | { kind: "submit"; text: string }
  | { kind: "interrupt" | "quit" | "sync" | "edit" }
  | { kind: "scroll"; direction: number; wheel?: boolean }
  | { kind: "pick"; index: number };

export class LineEditor {
  text = "";
  options = 0;
  approval = false;
  private history: string[] = [];
  private index = 0;
  private pending = "";

  feed(chunk: string): InputAction[] {
    const out: InputAction[] = [];
    const data = this.pending + chunk;
    this.pending = "";
    for (let i = 0; i < data.length; i++) {
      let key = data[i]!;
      if (key === "\x1b") {
        const rest = data.slice(i);
        // A bare Escape must not swallow a following control key.
        if (rest.length > 1 && !"[O\r\n".includes(rest[1]!)) continue;
        const seq = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|[\r\n])/s.exec(rest);
        if (!seq) {
          this.pending = rest.length < 64 ? rest : "";
          break;
        }
        key = seq[0].slice(1);
        i += key.length;
        if (key === "[?2026;2$y") out.push({ kind: "sync" });
        else if (key === "[5~" || key === "[6~") out.push({ kind: "scroll", direction: key === "[5~" ? -1 : 1 });
        else if (/^\[<6[45];\d+;\d+M$/.test(key)) out.push({ kind: "scroll", direction: key.startsWith("[<64") ? -1 : 1, wheel: true });
        else if (["[F", "OF", "[4~", "[8~"].includes(key)) out.push({ kind: "scroll", direction: 0 });
        else if (["\r", "\n", "[13;2u", "[13;3u", "[27;2;13~", "[27;3;13~"].includes(key)) {
          this.text += "\n";
          this.index = this.history.length;
          out.push({ kind: "edit" });
        } else if (["[A", "[B", "OA", "OB"].includes(key) && (!this.text || this.index < this.history.length)) {
          this.index = Math.min(this.history.length, Math.max(0, this.index + (key.endsWith("A") ? -1 : 1)));
          this.text = this.history[this.index] ?? "";
          out.push({ kind: "edit" });
        }
        continue;
      }
      if (key === "\x03") out.push({ kind: "interrupt" });
      else if (key === "\x04") {
        out.push({ kind: "quit" });
        break;
      } else if (key === "\r" || key === "\n") {
        const text = this.text.trim();
        this.text = "";
        if (text) this.history.push(text);
        this.index = this.history.length;
        out.push(text ? { kind: "submit", text } : { kind: "edit" });
      } else if (data.length === 1 && !this.text && this.approval && /[yYnN]/.test(key)) {
        out.push({ kind: "submit", text: key.toLowerCase() === "y" ? "yes" : "no" });
      } else if (data.length === 1 && !this.text && key >= "1" && key <= String(Math.min(this.options, 9))) {
        out.push({ kind: "pick", index: Number(key) - 1 });
      } else {
        if (key === "\x7f" || key === "\b") this.text = [...this.text].slice(0, -1).join("");
        else if (key === "\x15") this.text = "";
        else if (key >= " ") this.text += key;
        else continue;
        this.index = this.history.length;
        out.push({ kind: "edit" });
      }
    }
    return out;
  }
}
